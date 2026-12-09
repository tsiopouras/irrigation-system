# Frontend

React 19 + TypeScript interface for the smart irrigation demo. See the [project README](../README.md) for how to run it.

- `npm run dev`: development server on <http://localhost:5173>, proxying `/api` to the backend on port 8000
- `npm run build`: type-check and build into `dist/`, which the backend serves
- `src/pages/`: one file per section of the sidebar
- `src/components/`: shared UI (cards, charts, controls, alert items, device drawer, layout)
- `src/lib/`: API client, live-state store (WebSocket), formatting helpers, types
