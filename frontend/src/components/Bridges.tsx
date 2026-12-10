// MQTT broker and Modbus TCP connections (Settings → Connect devices).
import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useHistory } from './charts'
import { Badge, Button, Card, Details, Field, Input, Select, StatusDot } from './ui'
import { api } from '../lib/api'
import { ago } from '../lib/format'
import { t as _t, v as _v } from '../lib/i18n'
import { runAction, useCan, useSnap } from '../lib/store'

export interface MqttSettings {
  enabled: boolean
  host: string
  port: number
  tls: boolean
  username: string
  password: string
  topic_prefix: string
}
export interface ModbusRegister {
  device_id: string
  metric: string
  address: number
  kind: 'holding' | 'input'
  data_type: 'int16' | 'uint16' | 'int32' | 'uint32' | 'float32'
  word_order: 'big' | 'little'
  scale: number
  offset: number
}
export interface ModbusValve {
  device_id: string
  coil: number
  position_coil: number | null
}
export interface ModbusConnection {
  id?: string
  name: string
  enabled: boolean
  host: string
  port: number
  unit_id: number
  interval_s: number
  registers: ModbusRegister[]
  valves: ModbusValve[]
}
interface BridgeStatus {
  mqtt: { connected: boolean; error: string; received: number; last_message: number | null; prefix: string } | null
  modbus: { id: string; name: string; connected: boolean; error: string; polls: number; last_poll: number | null }[]
  mqtt_prefix: string
  browser: boolean
}

const METRICS = ['soil_moisture', 'temperature', 'humidity', 'flow', 'pressure', 'level', 'running', 'rain', 'wind_speed', 'battery']

const nowSec = () => Date.now() / 1000

function StatusLine({ connected, error, detail }: { connected: boolean; error: string; detail: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <StatusDot status={connected ? 'ok' : error ? 'critical' : 'unknown'} />
      <span className="font-medium">{_t(connected ? 'Connected' : error ? 'Not connected' : 'Connecting…')}</span>
      {detail && <span className="text-xs text-gray-500">{detail}</span>}
      {error && <span className="basis-full text-xs text-red-700">{error}</span>}
    </div>
  )
}

export function MqttCard({ status }: { status?: BridgeStatus }) {
  const isAdmin = useCan('admin')
  const snap = useSnap()
  const { data } = useHistory<{ settings: { mqtt: MqttSettings } }>(isAdmin ? '/api/settings' : null, 600000)
  const [m, setM] = useState<MqttSettings | null>(null)
  useEffect(() => {
    if (data && !m) setM(data.settings.mqtt)
  }, [data, m])
  const prefix = status?.mqtt_prefix ?? `irrigation/${snap.farm_ref}`
  const sensor = snap.devices.find((d) => d.source === 'external' && d.type === 'soil_moisture_sensor')?.id ?? 'SM-01'
  const valve = snap.devices.find((d) => d.source === 'external' && d.type === 'valve')?.id ?? 'V-01'
  const save = (next: MqttSettings) => runAction(() => api.put('/api/settings', { mqtt: next }), { success: next.enabled ? 'MQTT connection saved' : 'MQTT switched off', failure: 'The MQTT settings were not saved' })
  const st = status?.mqtt
  return (
    <Card title="MQTT broker" subtitle="For devices and gateways that publish to an MQTT broker (Mosquitto, EMQX, HiveMQ, The Things Stack, Meshlium)">
      {status?.browser ? (
        <p className="text-sm text-gray-600">{_t('MQTT works with the server version.')}</p>
      ) : (
        <>
          {st ? (
            <StatusLine connected={st.connected} error={st.error} detail={_t('{a} messages received', { a: _v(st.received) }) + (st.last_message ? ` · ${_t('last {a}', { a: ago(st.last_message, nowSec()) })}` : '')} />
          ) : (
            <p className="text-sm text-gray-600">{_t('Off. Enter your broker and switch it on.')}</p>
          )}
          {isAdmin && m && (
            <form
              className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
              onSubmit={(e) => {
                e.preventDefault()
                setM({ ...m, enabled: true })
                save({ ...m, enabled: true })
              }}
            >
              <Field label="Broker address">
                <Input required value={m.host} placeholder="mqtt.example.com" onChange={(e) => setM({ ...m, host: e.target.value.trim() })} />
              </Field>
              <Field label="Port">
                <Input type="number" min={1} max={65535} value={m.port} onChange={(e) => setM({ ...m, port: Number(e.target.value) })} />
              </Field>
              <Field label="Encryption (TLS)">
                <Select value={m.tls ? '1' : '0'} onChange={(e) => setM({ ...m, tls: e.target.value === '1', port: e.target.value === '1' && m.port === 1883 ? 8883 : e.target.value === '0' && m.port === 8883 ? 1883 : m.port })}>
                  <option value="0">{_t('Off (port 1883)')}</option>
                  <option value="1">{_t('On (port 8883)')}</option>
                </Select>
              </Field>
              <Field label="Username">
                <Input value={m.username} autoComplete="off" onChange={(e) => setM({ ...m, username: e.target.value })} />
              </Field>
              <Field label="Password">
                <Input type="password" value={m.password} autoComplete="new-password" onChange={(e) => setM({ ...m, password: e.target.value })} />
              </Field>
              <Field label="Topic prefix" hint={_t('Empty: {a}', { a: `irrigation/${snap.farm_ref}` })}>
                <Input value={m.topic_prefix} placeholder={`irrigation/${snap.farm_ref}`} onChange={(e) => setM({ ...m, topic_prefix: e.target.value.trim() })} />
              </Field>
              <div className="flex flex-wrap gap-2 sm:col-span-2 lg:col-span-3">
                <Button type="submit" variant="primary">
                  {_t(m.enabled ? 'Save and reconnect' : 'Connect')}
                </Button>
                {m.enabled && (
                  <Button type="button" onClick={() => {
                    setM({ ...m, enabled: false })
                    save({ ...m, enabled: false })
                  }}>
                    {_t('Switch off')}
                  </Button>
                )}
              </div>
            </form>
          )}
        </>
      )}
      <Details summary="Topics and message format">
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <code>{prefix}/devices/{sensor}/telemetry</code> — {_t('device → farm, the same JSON as the HTTPS messages, e.g.')} <code>{'{"readings": {"soil_moisture": 31.5}, "battery": 80}'}</code>
          </li>
          <li>
            <code>{prefix}/devices/{valve}/commands</code> — {_t('farm → valve:')} <code>{'{"id": "…", "action": "open"}'}</code>
          </li>
          <li>
            <code>{prefix}/devices/{valve}/ack</code> — {_t('valve → farm after carrying it out:')} <code>{'{"id": "…", "ok": true, "position": "open"}'}</code>
          </li>
          <li>
            <code>{prefix}/libelium</code> — {_t('Waspmote frames (text or binary) or Meshlium rows.')}
          </li>
          <li>{_t('Only devices marked as real devices on the map are accepted; everything else is listed in the event log as rejected.')}</li>
        </ul>
      </Details>
    </Card>
  )
}

const newRegister = (device_id: string): ModbusRegister => ({ device_id, metric: 'soil_moisture', address: 0, kind: 'holding', data_type: 'uint16', word_order: 'big', scale: 1, offset: 0 })
const newConnection = (): ModbusConnection => ({ name: 'PLC', enabled: true, host: '', port: 502, unit_id: 1, interval_s: 30, registers: [], valves: [] })

function ConnectionEditor({ conn, onChange, onRemove, realIds, valveIds, status }: {
  conn: ModbusConnection
  onChange: (c: ModbusConnection) => void
  onRemove: () => void
  realIds: string[]
  valveIds: string[]
  status?: BridgeStatus['modbus'][number]
}) {
  const setReg = (i: number, r: Partial<ModbusRegister>) => onChange({ ...conn, registers: conn.registers.map((x, j) => (j === i ? { ...x, ...r } : x)) })
  const setValve = (i: number, v: Partial<ModbusValve>) => onChange({ ...conn, valves: conn.valves.map((x, j) => (j === i ? { ...x, ...v } : x)) })
  const deviceSelect = (value: string, ids: string[], set: (v: string) => void, label: string) => (
    <Select aria-label={_t(label)} value={value} onChange={(e) => set(e.target.value)}>
      {!ids.includes(value) && <option value={value}>{value || '—'}</option>}
      {ids.map((id) => (
        <option key={id} value={id}>
          {id}
        </option>
      ))}
    </Select>
  )
  return (
    <div className="rounded-lg border border-gray-200 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {status ? (
          <StatusLine connected={status.connected} error={status.error} detail={status.last_poll ? _t('read {a}', { a: ago(status.last_poll, nowSec()) }) : ''} />
        ) : (
          <Badge>{_t(conn.enabled ? 'not saved yet' : 'off')}</Badge>
        )}
        <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={onRemove}>
          {_t('Remove')}
        </Button>
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Field label="Name">
          <Input value={conn.name} onChange={(e) => onChange({ ...conn, name: e.target.value })} />
        </Field>
        <Field label="IP address or host">
          <Input required value={conn.host} placeholder="192.168.1.50" onChange={(e) => onChange({ ...conn, host: e.target.value.trim() })} />
        </Field>
        <Field label="Port">
          <Input type="number" min={1} max={65535} value={conn.port} onChange={(e) => onChange({ ...conn, port: Number(e.target.value) })} />
        </Field>
        <Field label="Unit id">
          <Input type="number" min={0} max={255} value={conn.unit_id} onChange={(e) => onChange({ ...conn, unit_id: Number(e.target.value) })} />
        </Field>
        <Field label="Read every (s)">
          <Input type="number" min={1} max={3600} value={conn.interval_s} onChange={(e) => onChange({ ...conn, interval_s: Number(e.target.value) })} />
        </Field>
      </div>

      <div className="mt-4 text-xs font-medium text-gray-600">{_t('Registers → readings')}</div>
      {conn.registers.length === 0 && <p className="mt-1 text-xs text-gray-500">{_t('None yet.')}</p>}
      <div className="mt-1 space-y-2">
        {conn.registers.map((r, i) => (
          <div key={i} className="relative grid grid-cols-2 gap-2 rounded-md bg-gray-50 p-2 pr-10 lg:grid-cols-4">
            <Field label="Device">{deviceSelect(r.device_id, realIds, (v) => setReg(i, { device_id: v }), 'Device')}</Field>
            <Field label="Reading">
              <Select value={r.metric} onChange={(e) => setReg(i, { metric: e.target.value })}>
                {METRICS.map((x) => (
                  <option key={x} value={x}>
                    {_t(x)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Register address">
              <Input type="number" min={0} max={65535} value={r.address} onChange={(e) => setReg(i, { address: Number(e.target.value) })} />
            </Field>
            <Field label="Register type">
              <Select value={r.kind} onChange={(e) => setReg(i, { kind: e.target.value as ModbusRegister['kind'] })}>
                <option value="holding">{_t('holding')}</option>
                <option value="input">{_t('input')}</option>
              </Select>
            </Field>
            <Field label="Data type">
              <Select value={r.data_type} onChange={(e) => setReg(i, { data_type: e.target.value as ModbusRegister['data_type'] })}>
                {['uint16', 'int16', 'uint32', 'int32', 'float32'].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </Select>
            </Field>
            <Field label="Word order">
              <Select value={r.word_order} disabled={r.data_type.endsWith('16')} onChange={(e) => setReg(i, { word_order: e.target.value as ModbusRegister['word_order'] })}>
                <option value="big">{_t('high word first')}</option>
                <option value="little">{_t('low word first')}</option>
              </Select>
            </Field>
            <Field label="Scale">
              <Input type="number" step="any" value={r.scale} onChange={(e) => setReg(i, { scale: Number(e.target.value) })} />
            </Field>
            <Field label="Offset">
              <Input type="number" step="any" value={r.offset} onChange={(e) => setReg(i, { offset: Number(e.target.value) })} />
            </Field>
            <Button size="sm" variant="ghost" className="absolute right-1 top-1" aria-label={_t('Remove register')} icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => onChange({ ...conn, registers: conn.registers.filter((_, j) => j !== i) })} />
          </div>
        ))}
      </div>
      <Button size="sm" className="mt-2" icon={<Plus className="h-3.5 w-3.5" />} disabled={realIds.length === 0} onClick={() => onChange({ ...conn, registers: [...conn.registers, newRegister(realIds.find((id) => !valveIds.includes(id)) ?? realIds[0])] })}>
        {_t('Add register')}
      </Button>

      <div className="mt-4 text-xs font-medium text-gray-600">{_t('Valves → coils')}</div>
      {conn.valves.length === 0 && <p className="mt-1 text-xs text-gray-500">{_t('None yet.')}</p>}
      <div className="mt-1 space-y-2">
        {conn.valves.map((v, i) => (
          <div key={i} className="relative grid grid-cols-2 gap-2 rounded-md bg-gray-50 p-2 pr-10 lg:grid-cols-3">
            <Field label="Valve">{deviceSelect(v.device_id, valveIds, (x) => setValve(i, { device_id: x }), 'Valve')}</Field>
            <Field label="Coil to switch">
              <Input type="number" min={0} max={65535} value={v.coil} onChange={(e) => setValve(i, { coil: Number(e.target.value) })} />
            </Field>
            <Field label="Position coil" hint="Empty: the same coil">
              <Input type="number" min={0} max={65535} value={v.position_coil ?? ''} onChange={(e) => setValve(i, { position_coil: e.target.value === '' ? null : Number(e.target.value) })} />
            </Field>
            <Button size="sm" variant="ghost" className="absolute right-1 top-1" aria-label={_t('Remove valve')} icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => onChange({ ...conn, valves: conn.valves.filter((_, j) => j !== i) })} />
          </div>
        ))}
      </div>
      <Button size="sm" className="mt-2" icon={<Plus className="h-3.5 w-3.5" />} disabled={valveIds.length === 0} onClick={() => onChange({ ...conn, valves: [...conn.valves, { device_id: valveIds[0], coil: 0, position_coil: null }] })}>
        {_t('Add valve')}
      </Button>
    </div>
  )
}

export function ModbusCard({ status }: { status?: BridgeStatus }) {
  const isAdmin = useCan('admin')
  const snap = useSnap()
  const { data } = useHistory<{ settings: { modbus: ModbusConnection[] } }>(isAdmin ? '/api/settings' : null, 600000)
  const [list, setList] = useState<ModbusConnection[] | null>(null)
  const [dirty, setDirty] = useState(false)
  useEffect(() => {
    if (data && !list) setList(data.settings.modbus)
  }, [data, list])
  const real = snap.devices.filter((d) => d.source === 'external')
  const realIds = real.map((d) => d.id)
  const valveIds = real.filter((d) => d.type === 'valve').map((d) => d.id)
  const edit = (next: ModbusConnection[]) => {
    setList(next)
    setDirty(true)
  }
  const save = async () => {
    const ok = await runAction(() => api.put('/api/settings', { modbus: list }), { success: 'Modbus connections saved', failure: 'The Modbus connections were not saved' })
    if (ok === null) return
    setDirty(false)
    const fresh = await api.get<{ settings: { modbus: ModbusConnection[] } }>('/api/settings')
    setList(fresh.settings.modbus) // the server gives new connections their id
  }
  return (
    <Card title="Modbus TCP" subtitle="PLCs, pump controllers, inverters and I/O modules on your network: registers become readings, coils switch valves">
      {status?.browser ? (
        <p className="text-sm text-gray-600">{_t('Modbus works with the server version, on a computer in the same network as the devices.')}</p>
      ) : !isAdmin ? (
        <p className="text-sm text-gray-600">{_t('{a} connections', { a: _v(status?.modbus.length ?? 0) })}</p>
      ) : (
        list && (
          <div className="space-y-3">
            {realIds.length === 0 && <p className="rounded-md bg-gray-50 p-2 text-xs text-gray-600">{_t('First mark the devices as real devices on the map; only those can be linked to registers and coils.')}</p>}
            {list.map((c, i) => (
              <ConnectionEditor
                key={c.id ?? `new-${i}`}
                conn={c}
                realIds={realIds}
                valveIds={valveIds}
                status={status?.modbus.find((s) => s.id === c.id)}
                onChange={(n) => edit(list.map((x, j) => (j === i ? n : x)))}
                onRemove={() => edit(list.filter((_, j) => j !== i))}
              />
            ))}
            <div className="flex flex-wrap gap-2">
              <Button icon={<Plus className="h-4 w-4" />} onClick={() => edit([...list, newConnection()])}>
                {_t('Add Modbus device')}
              </Button>
              <Button variant="primary" disabled={!dirty} onClick={save}>
                {_t('Save and connect')}
              </Button>
            </div>
          </div>
        )
      )}
      <Details summary="How the values are converted">
        <ul className="list-disc space-y-1 pl-5">
          <li>{_t('reading = register value × scale + offset. Example: a sensor that sends 315 for 31.5 % needs scale 0.1.')}</li>
          <li>{_t('32-bit values (int32, uint32, float32) use two registers starting at the address; if the numbers look wrong, switch the word order.')}</li>
          <li>{_t('Addresses start at 0. If your manual lists 40001, enter 0 (holding); 30001 is input register 0.')}</li>
          <li>{_t('A valve opens when its coil is written 1 and closes with 0. The position coil is read back to confirm it.')}</li>
        </ul>
      </Details>
    </Card>
  )
}

export function Bridges() {
  const isManager = useCan('manager')
  const { data } = useHistory<BridgeStatus>(isManager ? '/api/connectors/status' : null, 3000)
  return (
    <>
      <MqttCard status={data ?? undefined} />
      <ModbusCard status={data ?? undefined} />
    </>
  )
}
