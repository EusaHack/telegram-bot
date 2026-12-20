// Ejemplo de integración para app Huawei Watch GT 5 (@system.fetch)
// IMPORTANTE:
// - API_URL y accessToken son MARCADORES; no incrustar secretos reales en código fuente.
// - Verificar en el dispositivo real: soporte TLS/CA del dominio HTTPS, conectividad
//   (Bluetooth vía teléfono vs Wi-Fi independiente) y almacenamiento seguro disponible.

import fetch from '@system.fetch';

const API_URL = 'https://TU_DOMINIO/api/v1';

export default {
  data: {
    status: 'Listo',
    loading: false,
    accessToken: '', // Cargar tras emparejamiento (/auth/pair) o almacenamiento seguro del reloj
    pendingOperationId: ''
  },

  request(method, endpoint, body, extraHeaders) {
    if (this.loading) return;
    this.loading = true;
    this.status = 'Consultando...';

    const headers = Object.assign(
      {
        Accept: 'application/json'
      },
      this.accessToken ? { Authorization: 'Bearer ' + this.accessToken } : {},
      body ? { 'Content-Type': 'application/json' } : {},
      extraHeaders || {}
    );

    fetch.fetch({
      url: API_URL + endpoint,
      method: method,
      header: headers,
      data: body ? JSON.stringify(body) : undefined,
      responseType: 'text',
      success: (res) => {
        this.loading = false;
        try {
          const parsed = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
          if (parsed && parsed.ok) {
            if (parsed.data && parsed.data.accessToken) {
              this.accessToken = parsed.data.accessToken;
              this.status = 'Emparejado OK';
              return;
            }
            if (parsed.data && parsed.data.operationId && parsed.data.status === 'pending_confirmation') {
              this.pendingOperationId = parsed.data.operationId;
              this.status = 'Código en Telegram (120s)';
              return;
            }
            this.status = parsed.message || ('HTTP ' + res.code);
          } else {
            const errCode = parsed && parsed.error ? parsed.error.code : res.code;
            this.status = (parsed && parsed.message ? parsed.message : 'Error') + ' [' + errCode + ']';
          }
        } catch (_e) {
          this.status = 'Respuesta inválida (' + res.code + ')';
        }
      },
      fail: (_data, code) => {
        this.loading = false;
        this.status = 'Error de red: ' + code;
      }
    });
  },

  // --- Conectividad y emparejamiento ---
  testNetwork() {
    this.request('GET', '/health');
  },

  pairWithCode(pairingCode) {
    this.request('POST', '/auth/pair', {
      pairingCode: pairingCode,
      deviceName: 'Huawei Watch GT 5'
    });
  },

  // --- Lectura ---
  server() { this.request('GET', '/server'); },
  pm2() { this.request('GET', '/pm2'); },
  logs() { this.request('GET', '/logs?lines=15'); },
  ec2() { this.request('GET', '/ec2/status'); },
  odooDbFecha() { this.request('GET', '/odoo/db/fecha'); },

  // --- Escritura DIRECTA sin código de confirmación (requiere WATCH_API_WRITE_TOKEN o /watch_pair write) ---
  directEc2Restart() {
    this.request('POST', '/direct/ec2/restart', {});
  },

  directOdooRestart() {
    this.request('POST', '/direct/odoo/restart', {});
  },

  directDeploy() {
    this.request('POST', '/direct/deploy', {});
  },

  directCita(appointmentId, state) {
    this.request('POST', '/direct/cita', {
      appointmentId: appointmentId,
      state: state
    });
  },

  directOdooDbFecha(date) {
    this.request('POST', '/direct/odoo/db/fecha', {
      date: date
    });
  },

  // --- Escritura con confirmación 2FA por Telegram ---
  requestEc2Restart() {
    this.request('POST', '/ec2/restart', {}, {
      'Idempotency-Key': 'watch-ec2-' + Date.now()
    });
  },

  requestOdooRestart() {
    this.request('POST', '/odoo/restart', {}, {
      'Idempotency-Key': 'watch-odoo-' + Date.now()
    });
  },

  requestCitaUpdate(appointmentId, state) {
    this.request('POST', '/cita', {
      appointmentId: appointmentId,
      state: state
    }, {
      'Idempotency-Key': 'watch-cita-' + appointmentId + '-' + Date.now()
    });
  },

  confirmOperation(telegramCode) {
    if (!this.pendingOperationId) {
      this.status = 'Sin operación pendiente';
      return;
    }
    this.request('POST', '/confirm', {
      operationId: this.pendingOperationId,
      code: String(telegramCode)
    });
  },

  checkOperationStatus() {
    if (!this.pendingOperationId) {
      this.status = 'Sin operación activa';
      return;
    }
    this.request('GET', '/operations/' + this.pendingOperationId);
  }
};
