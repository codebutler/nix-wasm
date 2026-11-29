/* Hot, present, user-readable, accessed mappings only. Each payload is the
 * virtual address of the next page; no compiler can eliminate the walk. */
#include <stdint.h>
#define U32(p) (*(volatile uint32_t *)(uintptr_t)(p))
#define U64(p) (*(volatile uint64_t *)(uintptr_t)(p))
static uint32_t tag[64], frame[64];
static inline uint32_t four(uint32_t va) {
  uint32_t table = 0x20000;
  uint32_t indices[] = {0, va >> 30, (va >> 21) & 511, (va >> 12) & 511};
  uint64_t pte = 0;
  for (int i = 0; i < 4; ++i) {
    pte = U64(table + 8 * indices[i]);
    if ((i != 3 && (pte & 15) != 1) || (i == 3 && (pte & 0x53) != 0x53))
      __builtin_trap();
    table = (uint32_t)((pte >> 10) << 12);
  }
  return table | (va & 4095);
}
uint32_t walk4(uint32_t va, int n) {
  while (n--)
    va = U32(four(va));
  return va;
}
uint32_t walk2(uint32_t va, int n) {
  while (n--) {
    uint32_t t = U32(0x10000 + 4 * (va >> 22));
    if (!t)
      __builtin_trap();
    uint32_t pte = U32(t + 4 * ((va >> 12) & 1023));
    if (!(pte & 1))
      __builtin_trap();
    va = U32((pte & ~4095u) | (va & 4095));
  }
  return va;
}
uint32_t tlb4(uint32_t va, int n) {
  while (n--) {
    uint32_t page = va >> 12, slot = page & 63;
    if (tag[slot] != page) {
      frame[slot] = four(va) & ~4095u;
      tag[slot] = page;
    }
    va = U32(frame[slot] + (va & 4095));
  }
  return va;
}
