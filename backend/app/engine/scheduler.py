"""Irrigation schedules evaluated against the simulation clock.

Schedules run exactly as the user configured them. Weather is only used to skip a run if
the user explicitly enabled "skip if rain is expected" on that schedule. Recommendations to
delay are shown separately and never override a schedule on their own.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import TYPE_CHECKING, Optional
from zoneinfo import ZoneInfo

from ..models import Schedule
from .controller import ControlError

if TYPE_CHECKING:  # pragma: no cover
    from ..service import FarmService


def _parse_time(hhmm: str) -> tuple[int, int]:
    h, m = hhmm.split(":")
    return int(h), int(m)


def runs_on(schedule: Schedule, day: date, tz: ZoneInfo) -> bool:
    rep = schedule.repeat
    if rep.type == "weekly":
        return day.weekday() in rep.days
    anchor = (date.fromisoformat(rep.start_date) if rep.start_date
              else datetime.fromtimestamp(schedule.created_at, tz).date())
    if rep.type == "once":
        return day == anchor
    if day < anchor:
        return False
    return (day - anchor).days % max(1, rep.every_days) == 0


def occurrence(schedule: Schedule, day: date, tz: ZoneInfo) -> float:
    h, m = _parse_time(schedule.start_time)
    return datetime(day.year, day.month, day.day, h, m, tzinfo=tz).timestamp()


def due_between(schedule: Schedule, start: float, end: float, tz: ZoneInfo) -> list[float]:
    """Occurrences of `schedule` in the half-open interval (start, end]."""
    out = []
    d = datetime.fromtimestamp(start, tz).date() - timedelta(days=1)
    last = datetime.fromtimestamp(end, tz).date()
    while d <= last:
        if runs_on(schedule, d, tz):
            ts = occurrence(schedule, d, tz)
            if start < ts <= end:
                out.append(ts)
        d += timedelta(days=1)
    return out


def next_run(schedule: Schedule, now: float, tz: ZoneInfo, horizon_days: int = 60) -> Optional[float]:
    d = datetime.fromtimestamp(now, tz).date()
    for _ in range(horizon_days + 1):
        if runs_on(schedule, d, tz):
            ts = occurrence(schedule, d, tz)
            if ts > now:
                return ts
        d += timedelta(days=1)
    return None


def describe_repeat(schedule: Schedule) -> str:
    rep = schedule.repeat
    names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    if rep.type == "weekly":
        if sorted(rep.days) == list(range(7)):
            return "Every day"
        return ", ".join(names[d] for d in sorted(rep.days)) or "No days selected"
    if rep.type == "once":
        return f"Once on {rep.start_date}"
    return "Every day" if rep.every_days == 1 else f"Every {rep.every_days} days"


class ScheduleRunner:
    def __init__(self, service: "FarmService"):
        self.s = service

    def tick(self, prev: float, now: float) -> None:
        s = self.s
        tz = s.tz
        for sched in list(s.schedules.values()):
            if not sched.enabled:
                continue
            for ts in due_between(sched, prev, now, tz):
                self._run(sched, ts)

    def _run(self, sched: Schedule, ts: float) -> None:
        s = self.s
        zone = s.zones.get(sched.zone_id)
        if zone is None:
            return
        reason: Optional[str] = None
        zrt = s.zone_rt[sched.zone_id]
        if zrt.get("paused"):
            reason = f"{zone.name} is paused"
        elif zrt.get("run"):
            reason = f"{zone.name} is already irrigating"
        elif sched.skip_if_rain:
            rain = s.weather.rain_expected(s.now, 12)
            current = s.weather.current().get("rain_rate", 0)
            if current > 0.5 or (rain["mm"] >= sched.rain_skip_mm and rain["probability"] >= 60):
                reason = (f"rain is {'falling' if current > 0.5 else 'expected'} "
                          f"({rain['mm']:.0f} mm forecast in the next 12 h) and this schedule is set to "
                          "skip when rain is expected")
        sched.last_run_at = s.now
        if reason:
            sched.last_result = f"Skipped: {reason}"
            s.log_event("schedule_skipped", f"Schedule skipped: {sched.name}", f"Skipped because {reason}.",
                        zone_id=sched.zone_id, data={"schedule_id": sched.id})
        else:
            try:
                res = s.controller.start_zone(sched.zone_id, sched.duration_min, user="scheduler",
                                              source="schedule", schedule_id=sched.id,
                                              valve_ids=sched.valve_ids or None)
                sched.last_result = "Started" if res["ok"] else f"Problem: {res['message']}"
            except ControlError as exc:
                sched.last_result = f"Not started: {exc}"
                s.log_event("schedule_skipped", f"Schedule could not start: {sched.name}", str(exc),
                            severity="warning", zone_id=sched.zone_id, data={"schedule_id": sched.id})
        s.persist_schedule(sched)
