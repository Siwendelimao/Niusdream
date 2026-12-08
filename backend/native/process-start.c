#include <libproc.h>
#include <sys/proc_info.h>
#include <stdint.h>
#include <errno.h>
// 1=exact kernel creation timestamp, 0=no such PID, -1=query failed.
int nis_process_start(int pid, uint64_t *sec, uint64_t *usec) {
    struct proc_bsdinfo info = {0};
    errno = 0;
    int n = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info));
    if (n == sizeof(info)) {
        *sec = info.pbi_start_tvsec; *usec = info.pbi_start_tvusec;
        return 1;
    }
    return errno == ESRCH ? 0 : -1;
}
