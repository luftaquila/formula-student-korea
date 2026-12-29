#pragma once
#include <stdint.h>

#define CDC_DATA_FS_IN_PACKET_SIZE 64U
#define CDC_DATA_FS_OUT_PACKET_SIZE 64U
enum { USBD_OK, USBD_BUSY, USBD_FAIL, USBD_STATE_CONFIGURED };
enum { CDC_SEND_ENCAPSULATED_COMMAND, CDC_GET_ENCAPSULATED_RESPONSE, CDC_SET_COMM_FEATURE,
       CDC_GET_COMM_FEATURE, CDC_CLEAR_COMM_FEATURE, CDC_SET_LINE_CODING, CDC_GET_LINE_CODING,
       CDC_SET_CONTROL_LINE_STATE, CDC_SEND_BREAK };
typedef struct { int TxState; } USBD_CDC_HandleTypeDef;
typedef struct { USBD_CDC_HandleTypeDef *pClassData; unsigned dev_state; } USBD_HandleTypeDef;
typedef struct {
    int8_t (*init)(void);
    int8_t (*deinit)(void);
    int8_t (*control)(uint8_t, uint8_t *, uint16_t);
    int8_t (*receive)(uint8_t *, uint32_t *);
} USBD_CDC_ItfTypeDef;
#define HAL_GPIO_WritePin(...) ((void)0)
#define __get_PRIMASK() 0
#define __set_PRIMASK(value) ((void)(value))
#define __disable_irq() ((void)0)
void USBD_CDC_SetRxBuffer(USBD_HandleTypeDef *, uint8_t *);
void USBD_CDC_ReceivePacket(USBD_HandleTypeDef *);
void USBD_CDC_SetTxBuffer(USBD_HandleTypeDef *, uint8_t *, uint16_t);
uint8_t USBD_CDC_TransmitPacket(USBD_HandleTypeDef *);
