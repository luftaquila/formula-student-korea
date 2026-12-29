#include "roles.h"
#include "board.h"
#include "node_id.h"
#include "usb.h"
#include "proto_usb.h"
#include "secure.h"
#include "keystore.h"

#if defined(NODE_DEBUG)
void debug_id(const char *role)
{
    static uint32_t dl;
    if ((uint32_t)(board_millis() - dl) < 1000u) { return; }
    dl = board_millis();
    char l[40];
    /* hand-built (no %llX needed); 32-bit halves of the chip id. */
    static const char hex[] = "0123456789ABCDEF";
    char *p = l;
    *p++ = '#'; *p++ = ' ';
    uint32_t hi = node_devid_hi(), lo = node_devid_lo();
    for (int i = 7; i >= 0; i--) { *p++ = hex[(hi >> (i * 4)) & 0xF]; }
    for (int i = 7; i >= 0; i--) { *p++ = hex[(lo >> (i * 4)) & 0xF]; }
    *p++ = ' ';
    while (*role) { *p++ = *role++; }
    *p++ = '\n'; *p = '\0';
    usb_write(l);
}
#endif

/* Write the fleet key from a PU_CMD_SETKEY command to the flash keystore and
 * reload it live. Common to both roles — any board is provisioned by plugging it
 * into USB and sending `K <64-hex>`. Write-only: there is no read-back command,
 * so the key can't be exfiltrated over serial. */
void provision_key(void)
{
    if (keystore_write(pu_setkey()) == 0) {
        sec_reload();
        pu_emit_ack("K");
    } else {
        pu_emit_err("keyfail");
    }
}
