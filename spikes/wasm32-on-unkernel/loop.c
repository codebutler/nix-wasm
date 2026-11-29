/* Same measured loop on both architectures. Use the guest's monotonic clock. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#define COUNT 4096

#ifdef __wasm__
extern long __syscall2(long, long, long);
extern long __syscall3(long, long, long, long);
static long now(struct timespec *ts) {
  return __syscall2(SYS_clock_gettime64, CLOCK_MONOTONIC, (long)ts);
}
static long output(const char *buf, int len) {
  return __syscall3(SYS_write, 1, (long)buf, len);
}
#else
static long now(struct timespec *ts) {
  return clock_gettime(CLOCK_MONOTONIC, ts);
}
static long output(const char *buf, int len) { return write(1, buf, len); }
#endif

static unsigned number(char *out, unsigned value) {
  unsigned n = value >= 10 ? number(out, value / 10) : 0;
  out[n] = '0' + value % 10;
  return n + 1;
}

static int run(void) {
  struct timespec a, b;
  int ppid = getppid();
  if (ppid <= 0 || now(&a))
    return 1;
  for (int i = 0; i < COUNT; i++)
    if (getppid() != ppid)
      return 2;
  if (now(&b))
    return 3;
  uint64_t ns = (b.tv_sec - a.tv_sec) * 1000000000LL + b.tv_nsec - a.tv_nsec;
  char line[64] = "hello ppid=";
  unsigned n = 11 + number(line + 11, ppid);
  const char label[] = " ns/call=";
  for (unsigned i = 0; i < sizeof(label) - 1; i++)
    line[n++] = label[i];
  n += number(line + n, ns / COUNT);
  line[n++] = '\n';
  return output(line, n) == n ? 0 : 4;
}
#if defined(__wasm__) && !defined(PROBE_CRT)
extern long __syscall1(long, long);
void _start(void) { __syscall1(SYS_exit_group, run()); }
#elif defined(PROBE_CRT)
int main(int argc, char **argv) {
  const char *marker = getenv("WASM_PROBE");
  if (argc != 1 || !argv[0][0] || !marker || strcmp(marker, "present"))
    return 5;
  return run();
}
#else
int main(void) { return run(); }
#endif
