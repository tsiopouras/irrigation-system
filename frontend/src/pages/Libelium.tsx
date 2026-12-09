// Libelium Waspmote connector: how hardware connects, registered Waspmotes and their sensor
// mappings, a virtual Waspmote that sends real frames through the parser, and the frame log.
import clsx from 'clsx'
import { Copy, Plus, Radio, Save, Send, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useHistory } from '../components/charts'
import { Badge, Button, Card, Details, Field, Input, Select } from '../components/ui'
import { api } from '../lib/api'
import { ENGINE } from '../lib/engine'
import { ago, fmtDateTime, TYPE_LABEL } from '../lib/format'
import { t as _t, tx as _tx, v as _v } from '../lib/i18n'
import { runAction, useCan, useSnap, useStore } from '../lib/store'
import type { DeviceType } from '../lib/types'

interface Calibration {
  raw_a: number
  value_a: number
  raw_b: number
  value_b: number
}
interface Binding {
  tag: string
  device_id: string
  metric: string | null
  index: number
  scale: number
  offset: number
  calibration: Calibration | null
  clamp: [number, number] | null
  note: string
}
interface LibNode {
  id: string
  waspmote_id: string
  name: string
  model: string
  connection: 'meshlium' | '4g' | 'wifi' | 'lorawan' | 'other'
  bindings: Binding[]
  notes: string
}
interface LogEntry {
  id: string
  ts: number
  source: string
  encoding?: string
  status: 'ok' | 'partial' | 'rejected' | 'duplicate' | 'unknown_node' | 'nothing_mapped' | 'invalid'
  waspmote_id: string | null
  node_id?: string | null
  fields: { tag: string; value: unknown }[]
  updated: { device_id: string; readings: Record<string, number> }[]
  problems: string[]
  unmapped?: string[]
  raw: string
}
interface LibInfo {
  nodes: LibNode[]
  templates: { id: string; title: string; model: string; sensors: { tag: string; device_type: DeviceType }[] }[]
  tags: Record<string, { label: string; unit: string }>
  binary_tags: string[]
  log: LogEntry[]
  settings: { open_meshlium_endpoint: boolean }
  weather_metrics: string[]
}

const CONNECTIONS: [LibNode['connection'], string][] = [
  ['meshlium', 'Meshlium gateway'],
  ['lorawan', 'LoRaWAN network server'],
  ['4g', '4G direct'],
  ['wifi', 'WiFi direct'],
  ['other', 'Other gateway'],
]
const READING_TYPES: DeviceType[] = ['soil_moisture_sensor', 'temperature_sensor', 'humidity_sensor', 'flow_meter', 'pressure_sensor', 'tank', 'weather_station']
const STATUS_TONE: Record<LogEntry['status'], 'green' | 'orange' | 'red' | 'gray' | 'blue'> = {
  ok: 'green',
  partial: 'orange',
  rejected: 'red',
  invalid: 'red',
  unknown_node: 'orange',
  nothing_mapped: 'orange',
  duplicate: 'gray',
}
const STATUS_TEXT: Record<LogEntry['status'], string> = {
  ok: 'accepted',
  partial: 'partly accepted',
  rejected: 'rejected',
  invalid: 'not a frame',
  unknown_node: 'unknown Waspmote',
  nothing_mapped: 'no mapped sensors',
  duplicate: 'repeated delivery',
}
const ENCODINGS: [string, string][] = [
  ['ascii', 'ASCII frame'],
  ['binary', 'Binary frame (v12)'],
  ['hex', 'Hex-encoded frame'],
  ['meshlium', 'Meshlium rows (JSON)'],
  ['lorawan', 'LoRaWAN uplink (The Things Stack)'],
]

function CopyText({ text, label }: { text: string; label: string }) {
  const toast = useStore((s) => s.toast)
  return (
    <div className="flex items-start gap-1.5">
      <code className="min-w-0 flex-1 rounded-md bg-gray-50 px-2 py-1.5 text-[11px] break-all">{text}</code>
      <Button
        size="sm"
        variant="ghost"
        aria-label={_t('Copy {a}', { a: _t(label) })}
        icon={<Copy className="h-3.5 w-3.5" />}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text)
            toast({ tone: 'success', title: _t('{a} copied', { a: _t(label) }) })
          } catch {
            toast({ tone: 'warning', title: 'Copy failed', message: 'Select the text and copy it by hand.' })
          }
        }}
      />
    </div>
  )
}

export default function LibeliumTab() {
  const canEdit = useCan('manager')
  const isAdmin = useCan('admin')
  const { data, error } = useHistory<LibInfo>(canEdit ? '/api/connectors/libelium' : null, 1500)
  const [prefillId, setPrefillId] = useState('')
  if (!canEdit) return <Card><p className="text-sm text-gray-600">{_t('Managing Waspmotes needs the manager role (switch user in the top-right menu).')}</p></Card>
  if (error) return <Card><p className="text-sm text-red-600">{error}</p></Card>
  if (!data) return <Card><p className="text-sm text-gray-500">{_t('Loading…')}</p></Card>
  return (
    <div className="space-y-4">
      <HowToConnect isAdmin={isAdmin} settings={data.settings} />
      <AddNode info={data} prefillId={prefillId} />
      {data.nodes.map((n) => (
        <NodeCard key={n.id} node={n} info={data} />
      ))}
      <FrameLog log={data.log} onAdd={(id) => setPrefillId(id)} />
    </div>
  )
}

// ---------------------------------------------------------------------- how to connect
function HowToConnect({ isAdmin, settings }: { isAdmin: boolean; settings: LibInfo['settings'] }) {
  const { data } = useHistory<{ device_key: string }>(isAdmin ? '/api/integration' : null, 60000)
  const [show, setShow] = useState(false)
  const base = typeof window !== 'undefined' ? window.location.origin : ''
  const key = data?.device_key ?? 'YOUR_DEVICE_KEY'
  const k = show ? key : 'YOUR_DEVICE_KEY'
  const url = `${base}/api/connectors/libelium/data?key=${k}`
  const template = '{"id_wasp": "#ID_WASP#", "id_secret": "#ID_SECRET#", "sensor": "#SENSOR#", "value": "#VALUE#", "timestamp": "#TIMESTAMP#"}'
  return (
    <Card title="Libelium Waspmote" subtitle="Waspmote and Plug & Sense! sensor nodes report through a Meshlium gateway, a LoRaWAN network server, or straight over 4G/WiFi">
      {ENGINE && (
        <p className="mb-3 rounded-md border border-orange-200 bg-orange-50 p-2.5 text-sm text-orange-900">
          {_t('This copy runs only in your browser, so real Waspmotes cannot reach it. Everything below still works with the virtual Waspmote; for real hardware use the server version.')}
        </p>
      )}
      <ol className="list-decimal space-y-1 pl-5 text-sm text-gray-700">
        <li>{_t('Add the Waspmote below with the Waspmote ID it puts in its frames (frame.setID / the node name in Meshlium). Its sensors become real devices on the map.')}</li>
        <li>{_t('Point its gateway at this server, using one of the ways below.')}</li>
        <li>{_t('Watch the frame log: every frame shows what it updated, or why it was refused.')}</li>
      </ol>
      {isAdmin && (
        <label className="mt-3 flex items-center gap-2 text-xs text-gray-600">
          <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} className="accent-brand-700" />
          {_t('Show the device key in the addresses')}
        </label>
      )}
      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <div className="rounded-md border border-gray-200 p-3 text-sm">
          <div className="font-medium">{_t('Meshlium (recommended)')}</div>
          <p className="mt-1 text-xs text-gray-600">{_t('Meshlium Manager → Cloud Connectors → HTTP(S): method POST, this URL, and this JSON body. Meshlium then forwards every measurement it receives.')}</p>
          <div className="mt-2 space-y-1.5">
            <CopyText text={url} label="Address" />
            <CopyText text={template} label="Body" />
          </div>
        </div>
        <div className="rounded-md border border-gray-200 p-3 text-sm">
          <div className="font-medium">{_t('LoRaWAN (The Things Stack, ChirpStack)')}</div>
          <p className="mt-1 text-xs text-gray-600">{_t('Add an HTTP webhook for uplink messages with this URL. The Waspmote frame is read from the payload; binary frames use the v12 sensor table, ASCII frames work with any tag.')}</p>
          <div className="mt-2">
            <CopyText text={url} label="Address" />
          </div>
        </div>
        <div className="rounded-md border border-gray-200 p-3 text-sm">
          <div className="font-medium">{_t('Waspmote 4G / WiFi, straight to this server')}</div>
          <p className="mt-1 text-xs text-gray-600">{_t('POST the frame (frame.buffer, frame.length) to the address above, or use the Meshlium frame-parser address below, which takes the frame in hex as the "frame" parameter.')}</p>
          <div className="mt-2 space-y-1.5">
            <CopyText text={`${base}/getpost_frame_parser.php?frame=<hex>&key=${k}`} label="Address" />
          </div>
          {isAdmin && (
            <label className="mt-2 flex items-start gap-2 text-xs text-gray-700">
              <input
                type="checkbox"
                className="mt-0.5 accent-brand-700"
                checked={settings.open_meshlium_endpoint}
                onChange={(e) => runAction(() => api.put('/api/connectors/libelium/settings', { open_meshlium_endpoint: e.target.checked }), { success: e.target.checked ? 'Frames accepted without key' : 'Key required again' })}
              />
              <span>{_t('Accept frames on that address without the key (for libraries that cannot add it). Anyone who knows a registered Waspmote ID could then send data for it.')}</span>
            </label>
          )}
        </div>
        <div className="rounded-md border border-gray-200 p-3 text-sm">
          <div className="font-medium">{_t('Test from a computer')}</div>
          <p className="mt-1 text-xs text-gray-600">{_t('The virtual Waspmote sends realistic frames over the network, exactly like hardware (in the backend folder):')}</p>
          <div className="mt-2">
            <CopyText text={`python -m app.connectors.emulator --url ${base} --key ${k} --waspmote AGR_01 --format ascii`} label="Command" />
          </div>
        </div>
      </div>
    </Card>
  )
}

// ---------------------------------------------------------------------- add
function AddNode({ info, prefillId }: { info: LibInfo; prefillId: string }) {
  const snap = useSnap()
  const [wid, setWid] = useState('')
  const [name, setName] = useState('')
  const [template, setTemplate] = useState(info.templates[0]?.id ?? '')
  const [connection, setConnection] = useState<LibNode['connection']>('meshlium')
  const [zone, setZone] = useState(snap.zones[0]?.id ?? '')
  useEffect(() => {
    if (prefillId) {
      setWid(prefillId)
      document.getElementById('add-waspmote')?.scrollIntoView({ behavior: 'smooth' })
    }
  }, [prefillId])
  const tpl = info.templates.find((x) => x.id === template)
  const add = async () => {
    const ok = await runAction(() => api.post('/api/connectors/libelium/nodes', { template, waspmote_id: wid.trim(), name: name.trim() || wid.trim(), connection, zone_id: zone || null }), { success: 'Waspmote added', failure: 'The Waspmote could not be added' })
    if (ok) {
      setWid('')
      setName('')
    }
  }
  return (
    <Card id="add-waspmote" title="Add a Waspmote" subtitle="Creates a real device on the map for each of its sensors, in the zone you choose">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Field label="Waspmote ID" hint="As in its frames, e.g. AGR_01">
          <Input value={wid} onChange={(e) => setWid(e.target.value.replace(/[#\s]/g, ''))} maxLength={40} placeholder="AGR_01" />
        </Field>
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder={_t('e.g. North field probe')} />
        </Field>
        <Field label="Type">
          <Select value={template} onChange={(e) => setTemplate(e.target.value)}>
            {info.templates.map((x) => (
              <option key={x.id} value={x.id}>
                {_t(x.title)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Connection">
          <Select value={connection} onChange={(e) => setConnection(e.target.value as LibNode['connection'])}>
            {CONNECTIONS.map(([v, l]) => (
              <option key={v} value={v}>
                {_t(l)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Zone">
          <Select value={zone} onChange={(e) => setZone(e.target.value)}>
            <option value="">{_t('Not in a zone (farm centre)')}</option>
            {snap.zones.map((z) => (
              <option key={z.id} value={z.id}>
                {_tx(z.name)}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {tpl && (
        <p className="mt-2 text-xs text-gray-600">
          {_t('Sensors')}: {tpl.sensors.map((s) => `${s.tag} → ${TYPE_LABEL[s.device_type]}`).join(' · ')}
        </p>
      )}
      <Button className="mt-3" variant="primary" icon={<Plus className="h-4 w-4" />} onClick={add} disabled={!wid.trim()}>
        {_t('Add Waspmote')}
      </Button>
    </Card>
  )
}

// ---------------------------------------------------------------------- node
function NodeCard({ node, info }: { node: LibNode; info: LibInfo }) {
  const snap = useSnap()
  const confirm = useStore((s) => s.confirm)
  const [draft, setDraft] = useState<LibNode>(node)
  const [dirty, setDirty] = useState(false)
  useEffect(() => {
    if (!dirty) setDraft(node)
  }, [node, dirty])
  const last = info.log.find((e) => e.node_id === node.id && (e.status === 'ok' || e.status === 'partial'))
  const devices = snap.devices.filter((d) => READING_TYPES.includes(d.type))
  const set = (i: number, patch: Partial<Binding>) => {
    setDirty(true)
    setDraft({ ...draft, bindings: draft.bindings.map((b, j) => (j === i ? { ...b, ...patch } : b)) })
  }
  const save = async () => {
    if (await runAction(() => api.put(`/api/connectors/libelium/nodes/${node.id}`, draft), { success: 'Mapping saved', failure: 'The mapping could not be saved' })) setDirty(false)
  }
  const remove = async () => {
    if (!(await confirm({ title: `Remove ${node.name}?`, message: 'Frames from this Waspmote are no longer accepted. Its devices stay on the map.', confirmLabel: 'Remove', tone: 'danger' }))) return
    await runAction(() => api.del(`/api/connectors/libelium/nodes/${node.id}`), { success: 'Waspmote removed' })
  }
  return (
    <Card
      title={`${node.name}`}
      subtitle={`${node.waspmote_id} · ${_t(node.model)} · ${_t(CONNECTIONS.find(([c]) => c === node.connection)?.[1] ?? node.connection)}`}
      actions={
        <div className="flex items-center gap-2">
          <Badge tone={last ? 'green' : 'gray'}>{last ? _t('last frame {a}', { a: ago(last.ts, snap.sim.now) }) : _t('no frames yet')}</Badge>
          <Button size="sm" variant="ghost" aria-label={_t('Remove')} icon={<Trash2 className="h-3.5 w-3.5" />} onClick={remove} />
        </div>
      }
    >
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead className="text-left text-xs font-medium text-gray-500">
            <tr>
              <th className="py-1.5 pr-2">{_t('Sensor tag')}</th>
              <th className="px-2 py-1.5">{_t('Device on the map')}</th>
              <th className="px-2 py-1.5">{_t('Conversion')}</th>
              <th className="py-1.5 pl-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {draft.bindings.map((b, i) => {
              const d = snap.devices.find((x) => x.id === b.device_id)
              const info2 = info.tags[b.tag]
              const mode = b.calibration ? 'calibration' : b.scale !== 1 || b.offset !== 0 ? 'scale' : 'none'
              return (
                <tr key={i} className="align-top">
                  <td className="py-2 pr-2">
                    <Input value={b.tag} onChange={(e) => set(i, { tag: e.target.value.replace(/[#:\s]/g, '').toUpperCase() })} className="w-24" aria-label={_t('Sensor tag')} />
                    {info2 && (
                      <div className="mt-1 text-[11px] text-gray-500">
                        {_t(info2.label)} {info2.unit && `(${info2.unit})`}
                      </div>
                    )}
                  </td>
                  <td className="px-2 py-2">
                    <Select value={b.device_id} onChange={(e) => set(i, { device_id: e.target.value })} aria-label={_t('Device on the map')}>
                      {devices.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.id} · {_tx(x.name)}
                          {x.source !== 'external' ? ` (${_t('simulated')})` : ''}
                        </option>
                      ))}
                    </Select>
                    {d?.type === 'weather_station' && (
                      <Select className="mt-1" value={b.metric ?? ''} onChange={(e) => set(i, { metric: e.target.value || null })} aria-label={_t('Weather value')}>
                        <option value="">{_t('Choose what it measures')}</option>
                        {info.weather_metrics.map((m) => (
                          <option key={m} value={m}>
                            {_t(m.replace('_', ' '))}
                          </option>
                        ))}
                      </Select>
                    )}
                    {d && d.source !== 'external' && <p className="mt-1 text-[11px] text-orange-700">{_t('Simulated device: switch it to a real device on the map to use this data.')}</p>}
                  </td>
                  <td className="px-2 py-2">
                    <Select
                      value={mode}
                      onChange={(e) => {
                        const m = e.target.value
                        set(i, m === 'calibration' ? { calibration: b.calibration ?? { raw_a: 0, value_a: 0, raw_b: 1, value_b: 1 }, scale: 1, offset: 0 } : m === 'scale' ? { calibration: null, scale: b.scale || 1, offset: b.offset } : { calibration: null, scale: 1, offset: 0, note: '' })
                      }}
                      aria-label={_t('Conversion')}
                    >
                      <option value="none">{_t('Use as sent')}</option>
                      <option value="scale">{_t('Multiply and add')}</option>
                      <option value="calibration">{_t('Two-point calibration')}</option>
                    </Select>
                    {mode === 'scale' && (
                      <div className="mt-1 flex items-center gap-1 text-xs">
                        ×<Input type="number" step="any" className="w-20" value={b.scale} onChange={(e) => set(i, { scale: Number(e.target.value) })} aria-label={_t('Multiply by')} />
                        +<Input type="number" step="any" className="w-20" value={b.offset} onChange={(e) => set(i, { offset: Number(e.target.value) })} aria-label={_t('Add')} />
                      </div>
                    )}
                    {b.calibration && (
                      <div className="mt-1 grid grid-cols-[auto_1fr_auto_1fr] items-center gap-1 text-xs">
                        {(['a', 'b'] as const).map((p) => (
                          <span key={p} className="contents">
                            <span className="text-gray-500">{_t(p === 'a' ? 'Raw (wet)' : 'Raw (dry)')}</span>
                            <Input type="number" step="any" value={b.calibration![`raw_${p}`]} onChange={(e) => set(i, { calibration: { ...b.calibration!, [`raw_${p}`]: Number(e.target.value) }, note: '' })} aria-label={_t(p === 'a' ? 'Raw (wet)' : 'Raw (dry)')} />
                            <span className="text-gray-500">→</span>
                            <Input type="number" step="any" value={b.calibration![`value_${p}`]} onChange={(e) => set(i, { calibration: { ...b.calibration!, [`value_${p}`]: Number(e.target.value) }, note: '' })} aria-label={_t('Value')} />
                          </span>
                        ))}
                      </div>
                    )}
                    {b.note === 'example calibration' && (
                      <p className="mt-1 text-[11px] text-orange-700">{_t('Example calibration only. Read the probe in wet and in dry soil and enter both readings with the moisture they mean.')}</p>
                    )}
                  </td>
                  <td className="py-2 pl-2 text-right">
                    <Button size="sm" variant="ghost" aria-label={_t('Remove')} icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => { setDirty(true); setDraft({ ...draft, bindings: draft.bindings.filter((_, j) => j !== i) }) }} />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => { setDirty(true); setDraft({ ...draft, bindings: [...draft.bindings, { tag: '', device_id: devices[0]?.id ?? '', metric: null, index: 0, scale: 1, offset: 0, calibration: null, clamp: null, note: '' }] }) }}>
          {_t('Map another tag')}
        </Button>
        <Button size="sm" variant="primary" icon={<Save className="h-3.5 w-3.5" />} onClick={save} disabled={!dirty}>
          {_t('Save mapping')}
        </Button>
        {dirty && (
          <Button size="sm" variant="ghost" onClick={() => { setDirty(false); setDraft(node) }}>
            {_t('Cancel')}
          </Button>
        )}
      </div>
      <VirtualWaspmote node={node} info={info} />
    </Card>
  )
}

// ---------------------------------------------------------------------- virtual Waspmote
const EXAMPLE: Record<string, number> = { SOIL: 2400, SOILT: 18.5, TCB: 24, HUMB: 58, ANE: 9.5, PLV: 0, PAR: 900, WF: 0, BAT: 86 }

function VirtualWaspmote({ node, info }: { node: LibNode; info: LibInfo }) {
  const tags = [...new Set([...node.bindings.map((b) => b.tag).filter(Boolean), 'BAT'])]
  const [values, setValues] = useState<Record<string, number>>(() => Object.fromEntries(tags.map((t) => [t, EXAMPLE[t] ?? 0])))
  const [encoding, setEncoding] = useState('ascii')
  const [auto, setAuto] = useState(false)
  const [last, setLast] = useState<{ sent: string; format: string; devices_updated: number; results: { status: string; problems: string[] }[] } | null>(null)
  const valuesRef = useRef(values)
  valuesRef.current = values
  const send = async (vals: Record<string, number>, quiet = false) => {
    try {
      const r = await api.post<NonNullable<typeof last>>(`/api/connectors/libelium/nodes/${node.id}/test`, { encoding, values: vals })
      setLast(r)
      if (!quiet) useStore.getState().toast({ tone: r.devices_updated ? 'success' : 'warning', title: _t('Frame sent: {a} devices updated', { a: _v(r.devices_updated) }), message: r.results[0]?.problems.join(' ') || undefined })
    } catch (e) {
      useStore.getState().toast({ tone: 'error', title: 'Frame refused', message: String((e as Error).message ?? e) })
      setAuto(false)
    }
  }
  useEffect(() => {
    if (!auto) return
    const id = window.setInterval(() => {
      // drift like a field: soil dries slowly, temperatures wander
      const next = { ...valuesRef.current }
      for (const t of Object.keys(next)) {
        if (t === 'SOIL') next[t] = Math.max(250, Math.round(next[t] - 20 - Math.random() * 30))
        else if (t === 'BAT') next[t] = Math.max(5, next[t])
        else if (t !== 'PLV' && t !== 'WF') next[t] = Math.round((next[t] + (Math.random() - 0.5) * 0.6) * 100) / 100
      }
      setValues(next)
      send(next, true)
    }, 10000)
    return () => window.clearInterval(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, encoding])
  return (
    <div className="mt-4 rounded-md border border-violet-200 bg-violet-50/50 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Radio className="h-4 w-4 text-violet-700" /> {_t('Virtual Waspmote')}
        </div>
        <span className="text-xs text-gray-600">{_t('Builds a real frame with these values and sends it through the same parser as hardware.')}</span>
      </div>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        {tags.map((t) => (
          <Field key={t} label={`${t}${info.tags[t]?.unit ? ` (${info.tags[t].unit})` : ''}`} className="w-28">
            <Input type="number" step="any" value={values[t] ?? 0} onChange={(e) => setValues({ ...values, [t]: Number(e.target.value) })} />
          </Field>
        ))}
        <Field label="Format" className="w-56">
          <Select value={encoding} onChange={(e) => setEncoding(e.target.value)}>
            {ENCODINGS.map(([v, l]) => (
              <option key={v} value={v}>
                {_t(l)}
              </option>
            ))}
          </Select>
        </Field>
        <Button variant="primary" icon={<Send className="h-4 w-4" />} onClick={() => send(values)}>
          {_t('Send frame')}
        </Button>
        <label className="flex min-h-9 items-center gap-2 text-sm">
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} className="accent-brand-700" />
          {_t('Send every 10 s')}
        </label>
      </div>
      {encoding !== 'ascii' && encoding !== 'hex' && encoding !== 'meshlium' && tags.some((t) => !info.binary_tags.includes(t)) && (
        <p className="mt-1 text-xs text-orange-700">{_t('Binary frames only carry tags of the v12 table; {a} are left out.', { a: tags.filter((t) => !info.binary_tags.includes(t)).join(', ') })}</p>
      )}
      {last && (
        <div className="mt-2 text-xs">
          <div className="text-gray-600">
            {_t('Sent')} ({_t(last.format)}) · {_t('{a} devices updated', { a: _v(last.devices_updated) })}
          </div>
          <pre className="mt-1 max-h-32 overflow-auto rounded bg-gray-900 p-2 text-[11px] break-all whitespace-pre-wrap text-gray-100">{last.sent}</pre>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------- log
function FrameLog({ log, onAdd }: { log: LogEntry[]; onAdd: (id: string) => void }) {
  const snap = useSnap()
  return (
    <Card title="Frame log" subtitle="The last frames received, newest first" bodyClass="p-0">
      {log.length === 0 ? (
        <p className="p-4 text-sm text-gray-500">{_t('No frames received yet.')}</p>
      ) : (
        <ul className="divide-y divide-gray-100">
          {log.map((e) => (
            <li key={e.id} className="px-4 py-2.5 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={STATUS_TONE[e.status]}>{_t(STATUS_TEXT[e.status])}</Badge>
                <span className="font-medium">{e.waspmote_id ?? '—'}</span>
                <span className="text-xs text-gray-500">
                  {fmtDateTime(e.ts)} · {_t(e.source)}
                </span>
                {e.status === 'unknown_node' && e.waspmote_id && (
                  <Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => onAdd(e.waspmote_id!)}>
                    {_t('Add this Waspmote')}
                  </Button>
                )}
              </div>
              {e.fields.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {e.fields.map((f, i) => (
                    <code key={i} className={clsx('rounded px-1.5 py-0.5 text-[11px]', e.unmapped?.includes(f.tag) ? 'bg-gray-100 text-gray-500' : 'bg-brand-50 text-brand-800')}>
                      {f.tag}:{Array.isArray(f.value) ? f.value.join(';') : String(f.value)}
                    </code>
                  ))}
                </div>
              )}
              {e.updated.length > 0 && (
                <div className="mt-1 text-xs text-gray-600">
                  {_t('Updated')}: {e.updated.map((u) => `${u.device_id} (${Object.entries(u.readings).map(([k, v]) => `${_t(k.replace('_', ' '))} ${v}`).join(', ')})`).join(' · ')}
                </div>
              )}
              {e.unmapped && e.unmapped.length > 0 && <div className="mt-1 text-xs text-gray-500">{_t('Not mapped: {a}', { a: e.unmapped.join(', ') })}</div>}
              {e.problems.map((p, i) => (
                <div key={i} className="mt-1 text-xs text-orange-800">
                  {_t(p)}
                </div>
              ))}
              <Details summary="Raw data">
                <pre className="text-[11px] break-all whitespace-pre-wrap">{e.raw}</pre>
              </Details>
            </li>
          ))}
        </ul>
      )}
      <p className="border-t border-gray-100 px-4 py-2 text-[11px] text-gray-500">{_t('Times are farm time ({a}).', { a: snap.farm.timezone })}</p>
    </Card>
  )
}
