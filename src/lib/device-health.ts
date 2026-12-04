import { DOORBELL } from '@/constants/doorbell';
import { PUSH } from '@/constants/push';
import type { Device, RemovedDevice } from '@/types/doorbell';
import { visitTime } from './visit-format';

export type DeviceHealthTone = 'ok' | 'warning' | 'idle';

function time(value: string | null) {
  return value ? new Date(value).getTime() : 0;
}

/**
 * Several notices accepted by the provider and none confirmed by the device: the provider can keep accepting
 * a subscription the browser replaced. It can also be a device whose session expired, which shows the
 * notification without confirming it, so the text asks for a test before reconnecting.
 */
function unconfirmedText(count: number, receivedAt: string | null) {
  // In parentheses: the time can end in «a. m.», which a period right after would double.
  const since = receivedAt ? ` (último recibido: ${visitTime(receivedAt)})` : '';
  return `Le enviamos ${count} avisos y no confirmó ninguno${since}. Enviale una prueba; si no le llega, eliminalo y volvé a conectarlo desde ese dispositivo.`;
}

/**
 * What the panel can say about a device's notifications, from the latest event: the device confirmed
 * a push, the provider accepted one (no confirmation yet), the provider rejected the last one, or none.
 * Before that, a device that stopped confirming the notices the provider accepts.
 */
export function deviceHealth(device: Pick<Device, 'last_success_at' | 'last_failure_at' | 'last_failure_status' | 'last_received_at' | 'unconfirmed_deliveries'>): { tone: DeviceHealthTone; text: string } {
  const { last_failure_at: failedAt, last_success_at: succeededAt, last_received_at: receivedAt } = device;
  const failure = time(failedAt);
  const success = time(succeededAt);
  const received = time(receivedAt);
  if (failedAt && failure > success && failure > received) {
    const status = device.last_failure_status ? ` (código ${device.last_failure_status})` : '';
    return { tone: 'warning', text: `No pudimos enviarle el último aviso${status} · ${visitTime(failedAt)}. Volvé a activar las notificaciones en ese celular.` };
  }
  if (device.unconfirmed_deliveries >= PUSH.unconfirmed.warningThreshold) return { tone: 'warning', text: unconfirmedText(device.unconfirmed_deliveries, receivedAt) };
  if (receivedAt && received >= success) return { tone: 'ok', text: `Recibió el último aviso · ${visitTime(receivedAt)}` };
  if (succeededAt) return { tone: 'ok', text: `Último aviso enviado · ${visitTime(succeededAt)}` };
  return { tone: 'idle', text: 'Todavía no recibió avisos. Enviale una prueba.' };
}

/** «31/10», in the home's time zone, so the server and the browser render the same day. */
function dayAndMonth(value: string) {
  return new Intl.DateTimeFormat('es-AR', { timeZone: DOORBELL.timeZone, day: '2-digit', month: '2-digit' }).format(new Date(value));
}

/**
 * What Devices says about a device the provider removed, which no longer shows in the list: what happened
 * and when (`lead`), why and how to bring it back (`detail`), and whose it was with the provider's status.
 */
export function removedDeviceNotice(device: Pick<RemovedDevice, 'name' | 'owner' | 'status' | 'removed_at'>) {
  return {
    lead: `«${device.name}» dejó de recibir avisos el ${dayAndMonth(device.removed_at)}`,
    detail: 'su navegador dio de baja la suscripción. Abrí Ringgg en ese celular para volver a conectarlo.',
    meta: `${device.owner ? `De ${device.owner}` : 'Sin dueño asignado'} · código ${device.status}`,
  };
}
