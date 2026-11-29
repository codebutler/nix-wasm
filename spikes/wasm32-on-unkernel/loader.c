/* binfmt_misc interpreter for the allowlisted direct-entry probe. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/auxv.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

int main(int argc, char **argv, char **envp) {
  if (argc < 2)
    return 126;
  int fd = open(argv[1], O_RDONLY);
  struct stat st;
  if (fd < 0 || fstat(fd, &st) || st.st_size <= 0 || st.st_size > (1 << 20))
    return 126;
  void *image = mmap(NULL, st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
  if (image == MAP_FAILED) {
    perror("image");
    return 126;
  }
  close(fd);
  /* Fixture links at 0x10000 with a 64 KiB C stack. Separate from ELF text. */
  void *base = mmap((void *)0x10000, 0x40000, PROT_READ | PROT_WRITE,
                    MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
  if (base != (void *)0x10000) {
    perror("low user mapping");
    return 126;
  }
  for (size_t i = 0; i < 0x40000; i += 4096)
    ((volatile char *)base)[i] = 0;
  uint32_t *word = (void *)0x30000;
  char *str = (void *)0x32000;
  *word++ = argc - 1;
  char **lists[] = {argv + 1, envp};
  for (int group = 0; group < 2; group++) {
    for (char **arg = lists[group]; *arg; ++arg) {
      size_t n = strlen(*arg) + 1;
      if ((uintptr_t)str + n > 0x4e000 || (uintptr_t)word >= 0x31000)
        return 126;
      *word++ = (uint32_t)(uintptr_t)str;
      memcpy(str, *arg, n);
      str += n;
    }
    *word++ = 0;
  }
  memcpy(str, (void *)getauxval(AT_RANDOM), 16);
  uint32_t aux[] = {AT_PAGESZ, 4096,     AT_RANDOM, (uint32_t)(uintptr_t)str,
                    AT_UID,    getuid(), AT_EUID,   geteuid(),
                    AT_GID,    getgid(), AT_EGID,   getegid(),
                    AT_NULL,   0};
  memcpy(word, aux, sizeof(aux));
  long rc = syscall(244, image, st.st_size);
  if (rc < 0) {
    perror("native entry");
    return 126;
  }
  return rc;
}
