// Types mirroring the backend snapshot (backend/app/service.py::snapshot).

export type Severity = 'info' | 'warning' | 'critical'
export type Health = 'ok' | 'warning' | 'critical' | 'offline' | 'unknown'
export type DeviceType =
  | 'valve'
  | 'soil_moisture_sensor'
  | 'temperature_sensor'
  | 'humidity_sensor'
  | 'flow_meter'
  | 'pressure_sensor'
  | 'pump'
  | 'tank'
  | 'weather_station'
  | 'gateway'

export interface Position {
  x: number
  y: number
  lat: number | null
  lng: number | null
}

export interface DeviceRuntime {
  connection: 'online' | 'offline' | 'intermittent' | 'unknown'
  last_seen: number | null
  battery: number | null
  signal: number | null
  readings: Record<string, number | string | boolean | null>
  quality: Record<string, string>
  error_codes: string[]
  value: number | null
  valid: boolean
  status: Health
  status_text: string
  issues: { id: string; title: string; severity: Severity }[]
  missed_pct: number
  desired?: 'open' | 'closed'
  open_since?: number | null
  last_activation?: number | null
  runtime_today_s?: number
  command_failed?: { code: string; message: string; action: string; ts: number } | null
  pending_command?: { id: string; action: string; ts: number } | null
}

export interface Device {
  id: string
  name: string
  type: DeviceType
  zone_id: string | null
  position: Position
  install_location: string
  battery_powered: boolean
  measurement: string | null
  unit: string | null
  normal_min: number | null
  normal_max: number | null
  comm: string
  model: string
  firmware: string
  installed_at: number
  maintenance_interval_days: number
  last_maintenance_at: number | null
  nominal_flow_lpm: number | null
  circuit: string | null
  capacity_l: number | null
  critical_device: boolean
  notes: string
  source: 'simulated' | 'external'
  report_interval_s: number | null
  runtime: DeviceRuntime
}

export interface Thresholds {
  moisture_critical_low: number
  moisture_low: number
  moisture_high: number
  moisture_target: number
}

export interface ZoneRun {
  started_at: number
  ends_at: number
  duration_min: number
  source: string
  schedule_id: string | null
  valve_ids: string[]
  started_by: string
}

export interface Zone {
  id: string
  name: string
  crop_id: string
  crop_name: string
  polygon: [number, number][]
  area_ha: number
  soil_type: string
  environment: 'open_field' | 'greenhouse'
  thresholds: Partial<Record<keyof Thresholds, number | null>>
  thresholds_effective: Thresholds
  daily_water_target_l: number | null
  water_target_l: number | null
  pressure_min_bar: number
  pressure_max_bar: number
  user_created: boolean
  notes: string
  metrics: {
    moisture: number | null
    moisture_sensors: string[]
    moisture_sensors_ok: number
    soil_temperature: number | null
    temperature: number | null
    temperature_source: string
    humidity: number | null
    humidity_source: string
    flow: number
    pressure: number | null
    open_valves: string[]
    valve_count: number
    litres_today: number
    litres_24h: number
    litres_7d: number
    status: 'idle' | 'irrigating' | 'paused'
    health: Health
    health_text: string
    issues: { id: string; title: string; severity: Severity }[]
  }
  runtime: {
    paused: boolean
    run: ZoneRun | null
    last_irrigation_start: number | null
    last_irrigation_end: number | null
    last_irrigation_litres: number | null
    next_scheduled: number | null
    auto: { status: string | null; runs_today: number; last_start: number | null; start_level: number } | null
  }
  auto: AutoIrrigation
}

export interface AutoIrrigation {
  enabled: boolean
  start_below: number | null
  mode: 'to_target' | 'fixed'
  duration_min: number
  max_duration_min: number
  windows: { start: string; end: string }[]
  skip_rain_mm: number | null
  rain_probability: number
  max_runs_per_day: number
  min_interval_h: number
  max_litres_per_day: number | null
  stop_at_target: boolean
}

export interface Alert {
  id: string
  key: string
  rule: string
  severity: Severity
  title: string
  description: string
  suggested_action: string
  target_type: 'zone' | 'device' | 'system'
  target_id: string | null
  zone_id: string | null
  device_ids: string[]
  status: 'active' | 'acknowledged' | 'resolved'
  created_at: number
  updated_at: number
  last_seen_at: number
  acknowledged_at: number | null
  acknowledged_by: string | null
  resolved_at: number | null
  resolved_by: string | null
  resolution_note: string | null
  occurrences: number
  technical: Record<string, unknown>
  source: string
}

export interface Recommendation {
  id: string
  zone_id: string
  zone_name: string
  type: string
  priority: 'high' | 'medium' | 'low'
  title: string
  message: string
  reasons: string[]
  suggested_action: string
  generated_at: number
  inputs: Record<string, number | null>
}

export interface ScheduleRepeat {
  type: 'weekly' | 'interval' | 'once'
  days: number[]
  every_days: number
  start_date: string | null
}

export interface Schedule {
  id: string
  name: string
  zone_id: string
  zone_name: string
  valve_ids: string[]
  start_time: string
  duration_min: number
  repeat: ScheduleRepeat
  repeat_text: string
  enabled: boolean
  skip_if_rain: boolean
  rain_skip_mm: number
  created_at: number
  last_run_at: number | null
  last_result: string | null
  next_run: number | null
}

export interface EventItem {
  id: string
  ts: number
  type: string
  severity: Severity
  title: string
  message: string
  zone_id: string | null
  device_id: string | null
  data: Record<string, unknown>
}

export interface CropProfile {
  id: string
  name: string
  moisture_critical_low: number
  moisture_low: number
  moisture_high: number
  moisture_target: number
  crop_coefficient: number
  daily_water_target_l_per_ha: number
  notes: string
}

export interface Pipe {
  id: string
  name: string
  kind: 'main' | 'submain' | 'greenhouse'
  circuit: string
  path: [number, number][]
}

export interface HourlyForecast {
  ts: number
  temperature: number
  humidity: number
  wind_speed: number
  rain_probability: number
  rain_mm: number
  condition: string
}

export interface DailyForecast {
  date: string
  ts: number
  temp_min: number
  temp_max: number
  humidity: number
  wind_max: number
  rain_probability: number
  rain_mm: number
  condition: string
}

export interface NotificationItem {
  id: string
  ts: number
  kind: string
  alert_id: string
  severity: Severity
  title: string
  zone_id: string | null
  read: boolean
}

export interface User {
  id: string
  name: string
  role: 'admin' | 'manager' | 'technician' | 'viewer'
  title: string
}

export interface Settings {
  offline_after_min: number
  low_battery_warning: number
  low_battery_critical: number
  leak_threshold_lpm: number
  consumption_alert_factor: number
  alert_resolve_delay_min: number
  maintenance_notice_days: number
  weather_source: 'auto' | 'simulated'
  currency: string
  water_price_per_m3: number
  pump_kwh_per_m3: number
  electricity_price_per_kwh: number
  season_start: string
  notification_channels: Record<string, { enabled: boolean; min_severity: Severity; target: string; config: Record<string, string>; send_resolved: boolean }>
  public_url: string
  weekly_report_enabled: boolean
  weekly_report_day: number
  weekly_report_hour: number
  weekly_report_to: string
}

export interface Snapshot {
  version: number
  sim: {
    now: number
    speed: number
    running: boolean
    speeds: number[]
    timezone: string
    mode: string
    provider: string
    weather_provider: string
    real_time: number
  }
  farm: {
    id: string
    name: string
    description: string
    timezone: string
    width_m: number
    height_m: number
    boundary: [number, number][]
    is_demo: boolean
    geo_origin: { lat: number; lng: number } | null
  }
  farm_ref: string
  farms: FarmSummary[]
  crops: CropProfile[]
  zones: Zone[]
  devices: Device[]
  pipes: Pipe[]
  schedules: Schedule[]
  alerts: Alert[]
  alert_counts: Record<Severity, number>
  recommendations: Recommendation[]
  weather: {
    current: Record<string, number | string | boolean | null>
    et0: number
    rain_today: number
    hourly: HourlyForecast[]
    daily: DailyForecast[]
    rain_next_24h: { mm: number; probability: number; starts_at: number }
    preset: string
    source: 'open-meteo' | 'simulated'
    testing: boolean
    fetched_at: number | null
    error: string
    available: boolean
  }
  overview: {
    health: Health
    health_text: string
    devices: Record<Health, number>
    device_total: number
    last_update: number | null
    water: {
      flow_now_lpm: number
      today_l: number
      week_l: number
      estimated_today_l: number
      yesterday_l: number
    }
    pressure_main: number | null
    zones_active: number
    zones_total: number
    avg_moisture: number | null
    avg_soil_temperature: number | null
    air_temperature: number | null
    air_humidity: number | null
    rain_today: number
    condition: string
    running: (ZoneRun & { zone_id: string; zone_name: string; flow: number })[]
    upcoming: { schedule_id: string; name: string; zone_id: string; zone_name: string; at: number; duration_min: number; zone_paused: boolean }[]
    paused: { zone_id: string; zone_name: string; since: number | null; by: string | null }[]
    attention: { zone_id: string; zone_name: string; health: Health; text: string }[]
    tank_level: number | null
  }
  events: EventItem[]
  notifications: { unread: number; items: NotificationItem[] }
  users: User[]
  settings: Settings
}

export interface FarmSummary {
  id: string
  name: string
  is_demo: boolean
  zones: number
  devices: number
  alerts: { critical: number; warning: number }
  default: boolean
  located: boolean
}

export interface ControlResult {
  ok: boolean
  partial?: boolean
  message: string
  results: { ok: boolean; code: string; message: string; device_id: string; action: string }[]
}
