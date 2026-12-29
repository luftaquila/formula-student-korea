#pragma once
#include <stdint.h>

void run_master(int radio_status);
void run_sensor(int radio_status);
void provision_key(void);
#if defined(NODE_DEBUG)
void debug_id(const char *role);
#endif

static inline void sat_inc_u16(uint16_t *value)
{
    if (*value != UINT16_MAX) { (*value)++; }
}
