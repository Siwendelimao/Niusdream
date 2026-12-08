#ifndef NIS_PROCESS_START_H
#define NIS_PROCESS_START_H
#include <stdint.h>
int nis_process_start(int pid, uint64_t *seconds, uint64_t *microseconds);
#endif
