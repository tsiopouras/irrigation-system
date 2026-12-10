"""A tiny Modbus TCP server for tests (coils and holding/input registers, unit id ignored)."""

from __future__ import annotations

import socket
import struct
import threading


class FakeModbusServer:
    def __init__(self) -> None:
        self.coils: dict[int, bool] = {}
        self.holding: dict[int, int] = {}
        self.input: dict[int, int] = {}
        self.stuck_coils: set[int] = set()  # writes to these are accepted but ignored
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(5)
        self.port = self.sock.getsockname()[1]
        self._stop = False
        threading.Thread(target=self._accept, daemon=True).start()

    def close(self) -> None:
        self._stop = True
        try:
            self.sock.close()
        except OSError:
            pass

    def _accept(self) -> None:
        while not self._stop:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._serve, args=(conn,), daemon=True).start()

    @staticmethod
    def _recv(conn: socket.socket, n: int) -> bytes:
        buf = b""
        while len(buf) < n:
            chunk = conn.recv(n - len(buf))
            if not chunk:
                raise ConnectionError
            buf += chunk
        return buf

    def _serve(self, conn: socket.socket) -> None:
        with conn:
            try:
                while not self._stop:
                    tid, proto, length = struct.unpack(">HHH", self._recv(conn, 6))
                    body = self._recv(conn, length)
                    unit, fc, data = body[0], body[1], body[2:]
                    pdu = self._handle(fc, data)
                    conn.sendall(struct.pack(">HHHB", tid, proto, len(pdu) + 1, unit) + pdu)
            except (ConnectionError, OSError):
                return

    def _handle(self, fc: int, data: bytes) -> bytes:
        if fc == 1:
            addr, count = struct.unpack(">HH", data[:4])
            bits = [self.coils.get(addr + i, False) for i in range(count)]
            out = bytearray((count + 7) // 8)
            for i, b in enumerate(bits):
                if b:
                    out[i // 8] |= 1 << (i % 8)
            return bytes([fc, len(out)]) + bytes(out)
        if fc in (3, 4):
            addr, count = struct.unpack(">HH", data[:4])
            table = self.holding if fc == 3 else self.input
            regs = [table.get(addr + i, 0) for i in range(count)]
            return bytes([fc, 2 * count]) + struct.pack(f">{count}H", *regs)
        if fc == 5:
            addr, value = struct.unpack(">HH", data[:4])
            if addr not in self.stuck_coils:
                self.coils[addr] = value == 0xFF00
            return bytes([fc]) + data[:4]
        return bytes([fc | 0x80, 1])  # illegal function
