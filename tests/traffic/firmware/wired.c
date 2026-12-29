#include <assert.h>
#include <string.h>
#include "controller_io.h"
#include "../../../competition/modules/traffic/device/wired/firmware/USB_DEVICE/App/usbd_cdc_if.c"

static USBD_CDC_HandleTypeDef cdc;
USBD_HandleTypeDef hUsbDeviceFS = { &cdc, USBD_STATE_CONFIGURED };
static uint8_t *rx, *tx;
static uint16_t size;
static int green, red;

void USBD_CDC_SetRxBuffer(USBD_HandleTypeDef *dev, uint8_t *buf) { rx = buf; }
void USBD_CDC_ReceivePacket(USBD_HandleTypeDef *dev) { memset(rx, 0xa5, APP_RX_DATA_SIZE); }
void USBD_CDC_SetTxBuffer(USBD_HandleTypeDef *dev, uint8_t *buf, uint16_t n) { tx = buf; size = n; }
uint8_t USBD_CDC_TransmitPacket(USBD_HandleTypeDef *dev) { cdc.TxState = 1; return USBD_OK; }
void controller_light(int g, int r) { green = g; red = r; }
controller_tx_t controller_send(const char *data, uint16_t n)
{
    uint8_t result = CDC_Transmit_FS((uint8_t *)data, n);
    return result == USBD_BUSY ? TX_BUSY : result == USBD_OK ? TX_ACCEPTED : TX_UNAVAILABLE;
}
static void receive(const char *bytes)
{
    uint32_t n = strlen(bytes);
    memcpy(rx, bytes, n);
    assert(CDC_Receive_FS(rx, &n) == USBD_OK);
}
static void expect(const char *value)
{
    assert(cdc.TxState);
    assert(size == strlen(value));
    assert(memcmp(tx, value, size) == 0);
    cdc.TxState = 0;
}

int main(void)
{
    CDC_Init_FS();
    receive("$");
    controller_poll(1);
    assert(!cdc.TxState);
    receive("HE");
    receive("LLO$G$R$X$?");
    controller_poll(2);
    expect("$HI!\n");
    controller_poll(3);
    assert(green && !red);
    expect("$OK G 3!\n");
    controller_poll(4);
    assert(!green && red);
    expect("$OK R!\n");
    controller_poll(5);
    assert(!green && !red);
    expect("$OK X!\n");
    controller_poll(6);
    expect("$E!\n");

    controller_capture(1, UINT32_MAX - 100);
    controller_capture(2, UINT32_MAX - 100);
    controller_capture(1, 99);  /* exactly 200 ms: bounce */
    controller_capture(1, 100);
    controller_poll(UINT32_MAX - 100);
    controller_poll(UINT32_MAX - 90);
    controller_poll(100);
    expect("$S 1 4294967195!\n"); /* transfer data survived BUSY */
    controller_poll(101);
    expect("$S 2 4294967195!\n");
    controller_poll(102);
    expect("$S 1 100!\n");
    assert(!controller_stats.busy_timeout);

    receive("$H$R");
    controller_poll(UINT32_MAX - 5);
    controller_poll(UINT32_MAX - 4);
    controller_poll(CONTROLLER_BUSY_MS - 5);
    assert(controller_stats.busy_timeout == 1);
    expect("$HI!\n");
    receive("$G");
    CDC_DeInit_FS();
    CDC_Init_FS();
    controller_poll(301);
    assert(!green && red && !cdc.TxState);
    hUsbDeviceFS.pClassData = 0;
    controller_capture(2, 400);
    controller_poll(401);
    assert(controller_stats.unavailable == 2);

    hUsbDeviceFS.pClassData = &cdc;
    for (unsigned n = 0; n < 300; ++n) {
        receive("$H");
        controller_poll(402 + n);
        expect("$HI!\n");
    }
    for (unsigned n = 0; n < 40; ++n) receive("$H");
    assert(controller_stats.input_overflow == 8);
    for (unsigned n = 0; n < 32; ++n) controller_poll(1000);
    assert(controller_stats.output_overflow == 15);
    expect("$HI!\n");
    return 0;
}
