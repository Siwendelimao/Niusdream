import type { openTeamV2Ledger } from './teamV2Ledger.ts'
import type { TeamFailureClass } from './teamV2Failure.ts'

type Ledger = ReturnType<typeof openTeamV2Ledger>
type Intake = Parameters<Ledger['receive']>[0]
type Job = NonNullable<ReturnType<Ledger['nextQueued']>>
/** 失败回执。`failure` 是**分流结论**（judge/env/delivery，判定在 `teamV2Failure`）——
 *  执行器只报"这是什么类"，怎么处置（返工几次/换人/停）是宿主的事，调度器不猜。 */
export type TeamV2ExecutionResult =
  | { kind: 'submitted'; artifact: string; report?: string; consumeNoteIds?: number[] }
  | { kind: 'failed'; evidence: string; failure?: { class: TeamFailureClass; kind?: string } }

/** Internal executor port: started() must come from this exact attempt's runtime start edge.
 * No workspace side effects before that edge; resolve only after the runner has settled. */
export type TeamV2Executor = (job: Job, started: (workspace?: string) => void) => Promise<TeamV2ExecutionResult>

/** 围栏复核的对象：一次尝试的身份 + 它该在哪个成员会话里持有副作用。 */
export type TeamV2FenceTarget = { requestId: number; attemptId: number; memberId: string }

/** One owner per parent team ledger. Live backend ownership and global limits belong to the host. */
export function createTeamV2Scheduler(ledger: Ledger, ports: {
  readUserMessage(messageId: string): string | undefined
  execute: TeamV2Executor
  /** ★1124：一单交付后按需求单的可执行判据自动验收（宿主实现；不实现=不自动验收）。 */
  autoVerify?: (input: { request: { id: number; revision: number; verify?: string | null; needsVisualCheck?: number | null }; attempt: { id: number; memberId: string }; artifact: string }) => Promise<void>
  /** ★1128：一单**结算为失败之后**的处置（宿主决定「换个人重派」还是「停下并上报」）。
   *  与 `autoVerify` 同一分工：调度器只管把失败事实落账，业务语义不在这里猜。
   *  不实现 = 不处置（失败就停在那，用户可重派）—— 老测试壳零影响。 */
  onFailure?: (input: {
    request: { id: number; revision: number; title: string }
    attempt: { id: number; memberId: string }
    evidence: string
    failure: { class: TeamFailureClass; kind?: string } | null
  }) => Promise<void> | void
  /** 有界槽位。当前只支持 1：2 槽必须配**每个 attempt 独立的写工作区**，
   *  否则两个成员会写同一个 workDir（相同文件/构建目录/端口），那不是并发而是互相踩。 */
  slots?: number
  /** ★第十三轮：开工门（fail-closed）。由宿主给判据：现在有没有"证明不了副作用状态"的事没结清。
   *  返回 null = 可以开工；返回字符串 = 挡住它的那条事实（原样进错误信息，给用户看）。
   *  放在 drain 入口而不是各个调用方：派工 / 重派 / 验收通过 / 围栏复核都会走 drain，
   *  只有一处判据才不会漏某条路。 */
  startBlocked?: () => string | null
  /** 结算/放槽前的**副作用围栏**：执行器交回结果（或抛错/被 abort）都不代表它拉起的工具子进程已经退出。
   *  只有这里返回 ok，才允许把这一单落成 submitted / failed / cancelled，也才允许下一个开工。
   *  参数就是 Job（`{request, attempt}`）—— 围栏复核时调度器传的是"当初挂起的那一单"，形状一致。
   *  不 ok ⇒ 进程状态无法核实 ⇒ 落 interrupted **并挂持久围栏**（`fence_hold`），
   *  之后任何一次 drain 都要先复核它，确认无残留才解除。 */
  drained?: (job: Job) => Promise<{ ok: true } | { ok: false; reason: string; pids?: Array<{ pid: number; startStamp: string | null }> }>
}) {
  const slots = ports.slots ?? 1
  if (!Number.isSafeInteger(slots) || slots < 1) throw new Error('Team V2 slot limit must be a positive integer')
  if (slots > 20) {
    /* ★1124（老板拍板）：并行度由**依赖关系和成员数**决定，不再人为卡在 2。
       团队上限 20 个成员，所以槽位上限也就是 20（每单已经有独立工作区，写隔离由 .nis-attempts/<attemptId> 保证）。
       再高没有意义：一个团队不会有比成员数更多的执行体。 */
    throw new Error('Team V2 supports at most 20 execution slots (team member limit)')
  }
  let draining = false
  /** 在飞期间又来了一次调度请求 ⇒ 本趟结束后再跑一趟（见 `drain()` 的注释，唤醒不许丢）。 */
  let drainAgain = false
  /** 本进程**正在执行**的 attempt（领单登记、收尾注销）。
   *  它不是缓存、也不是兜底：`runningMembers()` 里凡是这里没有的，就一定"没有执行者"
   *  （上个进程遗留的 running）—— 那是必须对账的真事实；反过来在这里的，是正常在跑。 */
  const inFlight = new Set<number>()
  /** 在飞那趟 drain 的**唤醒信号**（1129：新单到达时必须能叫醒它回去领单）。
   *
   *  病根（真机实测）：`drainOnce` 领满能领的单后阻塞在 `await Promise.race(槽)` 上等某个槽结束；
   *  这时新派来的需求单（给的是一个**空闲**成员）走 `drain()` ⇒ `draining === true` ⇒ 只置了
   *  `drainAgain` 就返回 —— 而那一趟还卡在 race 里，**没有任何东西叫它回去继续领单**，
   *  于是"有人空闲、新单已入队"却要等到现有某个槽自己结束才开工（实测 #4/#5 干等 36 分钟）。
   *
   *  实现用"序号 + 一次性 resolve"而不是布尔：唤醒可能落在**领单期间**（此时还没有等待中的 promise），
   *  序号会记住它，领单结束后比对序号就能立刻再领一轮，不会丢。 */
  let wakeSeq = 0
  let wakeResolve: (() => void) | null = null
  function wakeDrain(): void {
    wakeSeq++
    const pending = wakeResolve
    wakeResolve = null
    pending?.()
  }
  /* 围栏复核：只有能证明"该 attempt 的副作用已无残留"才解除 hold；证不出来就继续挡住所有开工。
     判据来自 drained 端口（后端的进程/后台任务事实），不是调度器自己的推断。
     ★1129i（真机实录：#29 的 pid 75684 我查的时候**已经不存在了**）：原来的写法拿**一瞬间的快照**当结论 ——
     命令/浏览器刚跑完还需要几百毫秒到几秒才真的消失，这一瞬间被判成"残留未清理" ⇒ 整个调度中断、
     单子落 interrupted，几秒后进程自己没了，队列却停在原地。
     ⇒ 现在给一个**退出窗口**：窗口内反复核（每 300ms，最长 5s），退干净就放行；
        超过总时限仍证不出"已停"才如实报错交人。判据没放宽（仍是"进程真的不在了"），只是不再用快照下结论。 */
  const FENCE_PROBE_WINDOW_MS = 5_000
  const FENCE_PROBE_INTERVAL_MS = 300
  async function releaseVerifiedFences(): Promise<void> {
    if (!ports.drained) return
    for (const hold of ledger.fenceHolds()) {
      const deadline = Date.now() + FENCE_PROBE_WINDOW_MS
      let probe = await ports.drained(hold)
      while (!probe.ok && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, FENCE_PROBE_INTERVAL_MS))
        probe = await ports.drained(hold)
      }
      if (!probe.ok) {
        throw new Error(
          `Team V2 has an unconfirmed side effect on attempt #${hold.attempt.id}（${probe.reason}）；` +
          `等了 ${FENCE_PROBE_WINDOW_MS / 1000} 秒仍证不出它已停下，任何排队任务都不许开工`)
      }
      ledger.releaseFence(hold.attempt.id, `围栏复核：成员会话已无残留进程/后台任务（原围栏：${hold.reason.slice(0, 400)}）`)
    }
  }
  /* 跑一单（并发槽里）。返回 1 = 结算了一单，0 = 这单不结算（用户取消等）。 */
  async function runOne(job: Job): Promise<number> {
    const { id, requestId } = job.attempt
    const edge = { started: false, settled: false }
    let result: TeamV2ExecutionResult | undefined
    let execFailure: unknown = null
    try {
      result = await ports.execute(job, workspace => {
        if (edge.settled || edge.started) throw new Error('Duplicate or late team start')
        /* 开工边沿 = 执行器真的开始跑的那一刻（依赖按当前版本重核 + 同成员排他都在 start 里）。 */
        ledger.start(requestId, id, workspace)
        edge.started = true
      })
      if (!edge.started) {
        /* 开工前就明确拒绝（授权失效/工作区不符）是合法结果：没有任何副作用 ⇒ 落 failed 让用户重派。 */
        const validEv = (v: unknown, max: number) => typeof v === 'string' && !!v.trim() && v.length <= max
        const refusedBeforeStart = result?.kind === 'failed' && validEv(result.evidence, 8_000)
        if (!refusedBeforeStart) throw new Error('Team executor returned without a start event')
      }
      const validText = (value: string, max: number) => typeof value === 'string' && !!value.trim() && value.length <= max
      if (!(result?.kind === 'submitted' && validText(result.artifact, 500)) &&
          !(result?.kind === 'failed' && validText(result.evidence, 8_000))) {
        throw new Error('Invalid team executor receipt')
      }
    } catch (error) {
      execFailure = error
    } finally {
      edge.settled = true
    }
    /* 副作用围栏：**执行器返回 / 抛错 / 被 abort，都不等于它拉起的工具子进程已经退出**。
       先确认进程真的不在了，才允许提交、结算、放下一单开工。
       围栏不过 ⇒ 落 interrupted 并挂持久围栏（下一次 drain 仍要复核它）。 */
    if (ports.drained) {
      const fence = await ports.drained(job)
      if (!fence.ok) {
        ledger.holdFence(requestId, id,
          `工具进程未确认退出，副作用状态未知（${fence.reason}）${execFailure ? `；执行器错误：${String(execFailure).slice(0, 7_000)}` : ''}`.slice(0, 8_000), fence.pids)
        throw new Error('Team execution left live tool processes: ' + fence.reason)
      }
    }
    if (execFailure) {
      /* 阶段2：**用户取消 ≠ 执行器异常**。有取消请求就落成 cancelled；
         没有取消请求才是"执行器未交回可确认结果"= interrupted（未知副作用，等人工核对）。 */
      if (ledger.cancelRequested(id)) {
        ledger.settleCancelled(requestId, id, `用户取消，执行器已中止：${String(execFailure).slice(0, 7800)}`)
        return 0
      }
      ledger.interrupt(requestId, id, edge.started ? 'running' : 'queued', `执行器未交回可确认结果：${String(execFailure).slice(0, 7900)}`)
      throw execFailure
    }
    const receipt = result!
    /* 阶段2：取消优先于迟到结果 —— 用户已经要求取消，这一单的执行结果不再采纳，
       不许因为"恰好跑完了"就把已取消的需求复活成 submitted。 */
    if (ledger.cancelRequested(id)) {
      ledger.settleCancelled(requestId, id, `用户取消；执行器返回的结果不再采纳（${receipt.kind}）`)
      return 0
    }
    if (receipt.kind === 'submitted') {
      /* ★一次原子交付：报告落库 + attempt 结算 + 该报告处理过的收件归属，同一事务。
         原来"先 submit 再 consume"两步之间掉电，会造成**已交付的补充在重派时被再投一遍**；
         反过来先消费后提交则会让补充永久丢失。合并后只有一个事实。 */
      ledger.submitWithNotes(requestId, id, receipt.artifact, receipt.report, receipt.consumeNoteIds || [])
      /* ★1124（老板拍板：无人值守要能自己验收）：交给宿主按需求单上的**可执行判据**判一次。
         判定失败由宿主自己决定「打回重做」还是「到上限判 rejected」—— 调度器只管把这一步接上槽位收尾，
         不在这里猜业务语义。没有判据 ⇒ 宿主什么都不做（那张单继续停在待验收等人）。 */
      if (ports.autoVerify) await ports.autoVerify({ request: job.request, attempt: job.attempt, artifact: receipt.artifact })
    }
    else {
      /* ★1128：失败**带类别落账**（judge/env/delivery）。分类是执行器读真实字段判出来的，
         这里只负责把它记成账本事实 —— 后续的轮次预算、换人、回归卡都读这一列，不再从证据文案里猜。 */
      ledger.fail(requestId, id, receipt.evidence, receipt.failure?.class ?? null)
      /* 处置交给宿主（换人 / 停并上报）。宿主没实现 = 保持"失败就停"的既有语义。 */
      if (ports.onFailure) {
        await ports.onFailure({ request: job.request, attempt: job.attempt, evidence: receipt.evidence, failure: receipt.failure ?? null })
      }
    }
    return 1
  }

  /** 真正的一趟调度（不含"是否已经在跑"的判定）：把队列推到"没有可领的单 / 槽都满"为止。 */
  async function drainOnce(): Promise<number> {
    /* ★1129 真机修真（批次 1 在跑时，批次 2 明明有空闲成员也开不了工）：
       原来这里一律「账本里有 running 就抛 Reconcile」—— 那把**本进程正在执行**的单也当成"遗留待对账"，
       于是只要有一个人在跑，整趟调度直接失败，空闲成员连同排队单全部停摆
       （实测：16:10 派了后续批次，#4 排到 16:53 批次 1 收尾都没开工）。
       正确判据（结构事实，不是放宽）：`running` 里**本进程没有执行者**的，才是上个进程遗留、
       必须对账的残留；本进程在跑的由 `inFlight` 认领，本次继续领新单 ——
       领单循环本身用 `skipMembers` 保证同一成员不并行，`slots` 保证并发上限。 */
    const orphans = ledger.runningMembers().filter(m => !inFlight.has(m.attemptId))
    if (orphans.length) throw new Error('Reconcile the previous team execution before dispatch')
    /* 阶段4补正：**围栏是跨次调度的**。上一次 drain 因副作用未确认而停下的尝试，
       在这一次 drain 里仍然挡路 —— 除非这次复核能证明残留已经消失。
       这不依赖任何内存标记：hold 在账本里，后端重启后照样生效。
       ★第十三轮：**必须在开工门之前做**。围栏只能由这里按 OS 事实解除；
       先判门就等于"要开工门放行才能解围栏、要解围栏才能过开工门" —— 那是死锁。 */
    await releaseVerifiedFences()
    /* ★第十三轮：开工门 —— 所有 drain 入口共用的唯一判据（派工/重派/验收通过/围栏复核…）。
       围栏已按 OS 事实处理完，这里再判"还有没有证明不了的东西"，有就不挑单。 */
    const blocked = ports.startBlocked?.()
    if (blocked) throw new Error('Team V2 start blocked: ' + blocked)
    /* 并发槽位：**最多同时 slots 个**，但队列要一路推到底（单槽时就是串行把队列跑空）。 */
    type Slot = { memberId: string; done: Promise<{ n: number; attemptId: number }> }
    const active = new Map<number, Slot>()   // attemptId → slot
    let settledCount = 0
    /* 槽里抛出的异常先攒着：**别让一个槽的错误打断另一个槽的等待** —— 那会留下 running 残留，
       下一次 drain 直接被 Reconcile 挡住（双槽实测：确认/放行后队列永久不开工）。 */
    const slotErrors: unknown[] = []
    for (;;) {
      /* 本轮领单开始前的唤醒序号：领单期间若又有新单到达（`wakeDrain`），序号会变 ⇒ 立刻再领一轮。 */
      const wakeAtEntry = wakeSeq
      const skipAttempts = new Set(active.keys())
      const skipMembers = new Set([...active.values()].map(s => s.memberId))
      while (active.size < slots) {
        /* ★1129 真机修真（批次 1 里一个人翻了，批次 2 的空闲成员连带停摆）：
           原来只要有槽抛错就 `break` 停止领新单 —— 那是把「这一单执行失败」当成「整个团队的调度坏了」，
           于是一个成员踩到围栏，其它空闲成员和排队单全部干等到本批跑完（实测：#2 在 16:29 因围栏中断，
           #4/#5 明明有 m1/m4 空闲，一直排到 16:53 才有人看它）。
           并行槽位的正确语义：**一单的成败与本趟其它单无关** —— 出错只记进 `slotErrors`，
           在飞的槽照旧等收尾、空闲的槽照旧领新单；错误在整趟收尾时统一抛（仍是"一次 drain 一个错误"）。 */
        /* 领取**不改状态**（开工仍由执行器回报的 start 边沿决定）：
           用"在飞的单 + 在飞的成员"排除，保证两槽不会拿到同一单，也不会让同一成员并行。 */
        const job = ledger.nextQueued({ skipAttempts, skipMembers })
        if (!job) break
        const attemptId = job.attempt.id
        skipAttempts.add(attemptId)
        skipMembers.add(job.attempt.memberId)
        /* 领单即登记"本进程在跑"：下一趟 drain 靠它区分「正常在跑」与「上个进程遗留的 running」。 */
        inFlight.add(attemptId)
        active.set(attemptId, {
          memberId: job.attempt.memberId,
          done: runOne(job)
            .then(n => ({ n, attemptId }))
            .catch((error) => { slotErrors.push(error); return { n: 0, attemptId } })
            .finally(() => { inFlight.delete(attemptId) }),
        })
      }
      if (!active.size) break
      /* 领单期间又来了新单 ⇒ 不阻塞，立刻回去再领一轮（新单可能属于一个空闲成员）。 */
      if (wakeSeq !== wakeAtEntry) continue
      /* 等"某个槽结束"**或**"新单到了"（见 `wakeDrain` 的注释：只有前者会让空闲成员一直等下去）。
         用显式判别而不是 Promise.race：唤醒口"只消费一次"由代码保证，
         "谁先就绪"也不再依赖 race 的取值细节 —— 调度正确性不该靠实现巧合。 */
      const first = await new Promise<{ n: number; attemptId: number } | null>(resolveOnce => {
        let settled = false
        const settle = (value: { n: number; attemptId: number } | null) => {
          if (settled) return
          settled = true
          resolveOnce(value)
        }
        for (const slot of active.values()) slot.done.then(settle)
        wakeResolve = () => settle(null)
      })
      /* 槽先结束 / 被唤醒都要清掉唤醒口：下一轮重新建，避免已消费的 resolve 留在变量里。 */
      wakeResolve = null
      if (first === null) continue
      settledCount += first.n
      active.delete(first.attemptId)
    }
    /* 所有槽都收尾了才抛异常（这时没有 running 残留，下一次 drain 不会卡在 Reconcile）。 */
    if (slotErrors.length) throw slotErrors[0]
    return settledCount
  }

  return {
    receive(input: Intake) {
      const source = ports.readUserMessage(input.messageId)
      if (typeof source !== 'string' || typeof input.quote !== 'string' || !input.quote.trim() || !source.includes(input.quote)) {
        throw new Error('Team request must cite the original user message')
      }
      return ledger.receive(input)
    },
    /** Called by the host after dispatch, executor settlement, or startup reconciliation. */
    /** 调度一次：最多并行 `slots` 单。返回本次**所有趟**结算的单数合计。 */
    async drain(): Promise<number> {
      /* ★1128（**唤醒不丢**）：在飞期间来的调度请求不再静默丢弃 —— 记一笔，本趟结束后
         立刻再跑一趟（合并成一次调用）。原来 `if (draining) return 0` 会把这次唤醒直接吃掉：
         只要它落在"本趟已经决定收尾、还没走完 finally"的尾部窗口里，那一次就永远没了，
         队列只能等下一个外部事件（用户再发一句话）。
         ⚠️ 诚实边界：队列不空时 `drainOnce` 的领单循环本来就会继续推进，所以这条改动
         **不是**"卡住"的主因修复，只堵住尾部窗口 —— 主因见 `deliverStageReports` 的投递门。 */
      if (draining) { drainAgain = true; wakeDrain(); return 0 }
      draining = true
      try {
        let total = 0
        do {
          drainAgain = false
          total += await drainOnce()
        } while (drainAgain)
        return total
      } finally { draining = false }
    },
  }
}
