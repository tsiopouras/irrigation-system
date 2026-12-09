// Real-world base maps for farms set up on a map (satellite imagery and street map).
import clsx from 'clsx'
import { Layers } from 'lucide-react'
import { useState } from 'react'
import { TileLayer } from 'react-leaflet'
import { t as _t } from '../lib/i18n'

export type BaseLayer = 'satellite' | 'streets'

const LAYERS: Record<BaseLayer, { url: string; attribution: string; maxNativeZoom: number }> = {
  satellite: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
    maxNativeZoom: 19,
  },
  streets: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '© OpenStreetMap contributors',
    maxNativeZoom: 19,
  },
}

export function BaseTiles({ layer }: { layer: BaseLayer }) {
  const l = LAYERS[layer]
  return <TileLayer key={layer} url={l.url} attribution={l.attribution} maxNativeZoom={l.maxNativeZoom} maxZoom={21} />
}

export function useBaseLayer(): [BaseLayer, (l: BaseLayer) => void] {
  const [layer, setLayer] = useState<BaseLayer>(() => (localStorage.getItem('baseLayer') as BaseLayer) || 'satellite')
  return [
    layer,
    (l) => {
      try {
        localStorage.setItem('baseLayer', l)
      } catch {
        /* private mode */
      }
      setLayer(l)
    },
  ]
}

export function BaseLayerSwitch({ layer, onChange, className }: { layer: BaseLayer; onChange: (l: BaseLayer) => void; className?: string }) {
  return (
    <div className={clsx('inline-flex items-center overflow-hidden rounded-md border border-gray-300 bg-surface text-xs shadow-sm', className)} role="group" aria-label={_t('Base map')}>
      <Layers className="mx-1.5 h-3.5 w-3.5 text-gray-500" aria-hidden />
      {(['satellite', 'streets'] as BaseLayer[]).map((l) => (
        <button key={l} type="button" onClick={() => onChange(l)} aria-pressed={layer === l} className={clsx('min-h-7 px-2 py-1 font-medium', layer === l ? 'bg-accent text-white' : 'text-gray-700 hover:bg-gray-50')}>
          {_t(l === 'satellite' ? 'Satellite' : 'Map')}
        </button>
      ))}
    </div>
  )
}
