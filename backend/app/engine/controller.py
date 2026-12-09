"""IrrigationController: the only place that sends commands to equipment.

Commands go through the active DataProvider and are checked against the device's
confirmed state. A command is only reported as successful if the device confirmed it;
failures are returned to the user, written to the audit log, and immediately evaluated by
the monitoring engine so the matching alert appears.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Optional

from ..providers.messages import CommandResult, DeviceCommand

if TYPE_CHECKING:  # pragma: no cover
    from ..service import FarmService


class ControlError(Exception):
    """Raised for requests that are refused before reaching equipment (bad state, etc.)."""


class IrrigationController:
    def __init__(self, service: "FarmService"):
        self.s = service

    # ------------------------------------------------------------------ valves
    def _command_valve(self, valve_id: str, action: str, user: str, reason: str) -> CommandResult:
        s = self.s
        v = s.devices.get(valve_id)
        if v is None or v.type != "valve":
            raise ControlError("Valve not found")
        rt = s.dev_rt[valve_id]
        target = "open" if action == "open" else "closed"
        prev_desired = rt.get("desired", "closed")
        rt["desired"] = target
        if target == "closed" and prev_desired != "closed":
            rt["closed_at"] = s.now  # flow takes a moment to stop after a valve closes
        if v.source == "external":
            result = s.queue_command(v, action, user, reason)
            s.log_event("command_sent", f"Command sent: {action} {v.name}",
                        f"Requested by {user}" + (f" ({reason})" if reason else "")
                        + ". Waiting for the device to confirm.", zone_id=v.zone_id, device_id=valve_id)
            rt["command_failed"] = None
            if target == "open":
                rt["last_activation"] = s.now
            else:
                s.close_valve_runtime(valve_id)
            s.audit(user, f"valve.{action}", valve_id, True, result.message)
            return result
        result = s.provider.send_command(
            DeviceCommand(device_id=valve_id, action=action, requested_by=user, reason=reason),  # type: ignore[arg-type]
            s.now,
        )
        if result.ok:
            rt["command_failed"] = None
            rt["readings"]["position"] = result.details.get("reported_position", target)
            if target == "open":
                rt["last_activation"] = s.now
                if prev_desired != "open":
                    rt["open_since"] = s.now
            else:
                s.close_valve_runtime(valve_id)
            s.log_event("valve_opened" if target == "open" else "valve_closed",
                        f"{v.name} {'opened' if target == 'open' else 'closed'}",
                        f"Requested by {user}" + (f" ({reason})" if reason else ""),
                        zone_id=v.zone_id, device_id=valve_id)
        else:
            rt["command_failed"] = {"code": result.code, "message": result.message,
                                    "action": action, "ts": s.now}
            if target == "open" and result.code == "POSITION_MISMATCH":
                rt["open_since"] = s.now
            s.log_event("command_failed", f"Command failed: {action} {v.name}", result.message,
                        severity="warning", zone_id=v.zone_id, device_id=valve_id,
                        data={"code": result.code})
        s.audit(user, f"valve.{action}", valve_id, result.ok, result.message)
        return result

    def open_valve(self, valve_id: str, user: str, reason: str = "manual") -> dict[str, Any]:
        v = self.s.devices.get(valve_id)
        if v and v.zone_id and self.s.zone_rt.get(v.zone_id, {}).get("paused"):
            raise ControlError(f"{self.s.zone_name(v.zone_id)} is paused. Resume the zone before opening its valves.")
        res = self._command_valve(valve_id, "open", user, reason)
        self.s.after_command()
        return self._result([res])

    def close_valve(self, valve_id: str, user: str, reason: str = "manual") -> dict[str, Any]:
        res = self._command_valve(valve_id, "close", user, reason)
        # if every valve of a running zone is now closed, the run is over
        v = self.s.devices[valve_id]
        if v.zone_id:
            run = self.s.zone_rt.get(v.zone_id, {}).get("run")
            if run and all(self.s.dev_rt[x].get("desired") == "closed" for x in run["valve_ids"]):
                self._finish_run(v.zone_id, "stopped", user)
        self.s.after_command()
        return self._result([res])

    # ------------------------------------------------------------------ zones
    def start_zone(self, zone_id: str, duration_min: float, user: str, source: str = "manual",
                   schedule_id: Optional[str] = None, valve_ids: Optional[list[str]] = None) -> dict[str, Any]:
        s = self.s
        zone = s.zones.get(zone_id)
        if zone is None:
            raise ControlError("Zone not found")
        zrt = s.zone_rt[zone_id]
        if zrt.get("paused"):
            raise ControlError(f"{zone.name} is paused. Resume it before starting irrigation.")
        if zrt.get("run"):
            raise ControlError(f"{zone.name} is already irrigating.")
        if not 1 <= duration_min <= 720:
            raise ControlError("Duration must be between 1 and 720 minutes.")
        zone_valves = [v.id for v in s.valves() if v.zone_id == zone_id]
        targets = [x for x in (valve_ids or zone_valves) if x in zone_valves]
        if not targets:
            raise ControlError(f"{zone.name} has no valves assigned, so it cannot be irrigated.")
        results = [self._command_valve(vid, "open", user, f"{source} irrigation") for vid in targets]
        opened = [r.device_id for r in results if r.ok]
        if opened:
            zrt["run"] = {
                "started_at": s.now,
                "ends_at": s.now + duration_min * 60,
                "duration_min": duration_min,
                "source": source,
                "schedule_id": schedule_id,
                "valve_ids": targets,
                "started_by": user,
                "litres_at_start": zrt.get("litres_total", 0.0),
            }
            zrt["last_irrigation_start"] = s.now
            s.log_event("irrigation_started", f"Irrigation started: {zone.name}",
                        f"{len(opened)} of {len(targets)} valves opened for {duration_min:g} min "
                        f"({'schedule' if source == 'schedule' else 'automatic irrigation' if source == 'auto' else 'started by ' + user}).",
                        zone_id=zone_id, data={"schedule_id": schedule_id, "duration_min": duration_min})
        else:
            s.log_event("irrigation_failed", f"Irrigation could not start: {zone.name}",
                        "No valve confirmed opening.", severity="warning", zone_id=zone_id)
        s.audit(user, "zone.start", zone_id, bool(opened) and len(opened) == len(targets),
                f"{len(opened)}/{len(targets)} valves opened")
        s.after_command()
        return self._result(results, zone_label=zone.name)

    def stop_zone(self, zone_id: str, user: str, reason: str = "stopped") -> dict[str, Any]:
        s = self.s
        zone = s.zones.get(zone_id)
        if zone is None:
            raise ControlError("Zone not found")
        zone_valves = [v.id for v in s.valves() if v.zone_id == zone_id]
        to_close = [vid for vid in zone_valves
                    if s.dev_rt[vid].get("desired") == "open"
                    or s.dev_rt[vid]["readings"].get("position") == "open"]
        results = [self._command_valve(vid, "close", user, reason) for vid in to_close]
        if s.zone_rt[zone_id].get("run"):
            self._finish_run(zone_id, "stopped", user)
        s.audit(user, "zone.stop", zone_id, all(r.ok for r in results), reason)
        s.after_command()
        if not results:
            return {"ok": True, "message": f"{zone.name} is not irrigating; nothing to stop.", "results": []}
        return self._result(results, zone_label=zone.name)

    def pause_zone(self, zone_id: str, user: str) -> dict[str, Any]:
        s = self.s
        zone = s.zones.get(zone_id)
        if zone is None:
            raise ControlError("Zone not found")
        res = None
        if s.zone_rt[zone_id].get("run") or any(
                s.dev_rt[v.id].get("desired") == "open" for v in s.valves() if v.zone_id == zone_id):
            res = self.stop_zone(zone_id, user, "zone paused")
        s.zone_rt[zone_id]["paused"] = True
        s.zone_rt[zone_id]["paused_at"] = s.now
        s.zone_rt[zone_id]["paused_by"] = user
        s.log_event("zone_paused", f"{zone.name} paused", f"Paused by {user}. Schedules will not start this zone.",
                    zone_id=zone_id)
        s.audit(user, "zone.pause", zone_id, True, "")
        s.after_command()
        if res and not res["ok"]:
            return {**res, "message": f"{zone.name} paused, but some valves did not confirm closing. " + res["message"]}
        return {"ok": True, "message": f"{zone.name} paused. Scheduled irrigation will be skipped until resumed.",
                "results": res["results"] if res else []}

    def resume_zone(self, zone_id: str, user: str) -> dict[str, Any]:
        s = self.s
        zone = s.zones.get(zone_id)
        if zone is None:
            raise ControlError("Zone not found")
        s.zone_rt[zone_id]["paused"] = False
        s.log_event("zone_resumed", f"{zone.name} resumed", f"Resumed by {user}.", zone_id=zone_id)
        s.audit(user, "zone.resume", zone_id, True, "")
        s.after_command()
        return {"ok": True, "message": f"{zone.name} resumed.", "results": []}

    # ------------------------------------------------------------------ runtime
    def _finish_run(self, zone_id: str, how: str, user: str = "system") -> None:
        s = self.s
        zrt = s.zone_rt[zone_id]
        run = zrt.get("run")
        if not run:
            return
        litres = zrt.get("litres_total", 0.0) - run.get("litres_at_start", 0.0)
        minutes = (s.now - run["started_at"]) / 60
        zrt["run"] = None
        zrt["last_irrigation_end"] = s.now
        zrt["last_irrigation_litres"] = litres
        zrt["last_irrigation_minutes"] = minutes
        name = s.zone_name(zone_id)
        if how == "completed":
            s.log_event("irrigation_completed", f"Irrigation completed: {name}",
                        f"Ran {minutes:.0f} min and used about {litres:,.0f} L.",
                        zone_id=zone_id, data={"litres": round(litres), "minutes": round(minutes, 1),
                                               "source": run.get("source"), "schedule_id": run.get("schedule_id")})
            s.alerts.raise_event_alert(
                f"irrigation_completed:{zone_id}", f"Irrigation completed: {name}",
                f"{name} ran for {minutes:.0f} minutes and used about {litres:,.0f} litres.", s.now,
                zone_id=zone_id, rule="irrigation_completed")
        else:
            s.log_event("irrigation_stopped", f"Irrigation stopped: {name}",
                        f"Stopped after {minutes:.0f} min by {user}; about {litres:,.0f} L used.",
                        zone_id=zone_id, data={"litres": round(litres), "minutes": round(minutes, 1),
                                               "source": run.get("source")})

    def tick(self) -> None:
        """End irrigation runs whose time is up."""
        s = self.s
        for zid, zrt in s.zone_rt.items():
            run = zrt.get("run")
            if run and s.now >= run["ends_at"]:
                results = [self._command_valve(vid, "close", "system", "run finished")
                           for vid in run["valve_ids"]
                           if s.dev_rt.get(vid, {}).get("desired") == "open"]
                self._finish_run(zid, "completed")
                if any(not r.ok for r in results):
                    s.log_event("command_failed", f"{s.zone_name(zid)}: some valves did not close",
                                "; ".join(r.message for r in results if not r.ok),
                                severity="critical", zone_id=zid)

    @staticmethod
    def _result(results: list[CommandResult], zone_label: str = "") -> dict[str, Any]:
        ok = all(r.ok for r in results)
        failed = [r for r in results if not r.ok]
        if ok:
            msg = results[0].message if len(results) == 1 else f"{zone_label}: all {len(results)} valves confirmed."
        elif len(results) == 1:
            msg = failed[0].message
        else:
            msg = (f"{zone_label}: {len(results) - len(failed)} of {len(results)} valves confirmed. "
                   + " ".join(r.message for r in failed))
        return {"ok": ok, "partial": (not ok and len(failed) < len(results)), "message": msg,
                "results": [r.model_dump() for r in results]}
