import { Monitor, Usb, Wifi } from 'lucide-react'
import type { DeviceRecord } from '../../electron/contracts'
import './connection-method-label.css'

export function ConnectionMethodLabel({ method }: { method: DeviceRecord['method'] }) {
  const Icon = method === 'USB' ? Usb : method === 'Wi-Fi' ? Wifi : Monitor
  return <span className="connection-method-label"><Icon aria-hidden="true" /><span>{method}</span></span>
}
