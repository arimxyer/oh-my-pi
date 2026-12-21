#!/usr/bin/env python3
"""Print KWin layout events as JSON lines. Requires dbus-python and PyGObject."""

import json
import os
import sys

import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib


class Observer(dbus.service.Object):
    def __init__(self, bus):
        self.owner = None
        self.snapshot = ""
        self.watch = bus.watch_name_owner("org.kde.KWin", self.set_owner)
        super().__init__(bus, "/Observer")

    def set_owner(self, owner):
        if self.owner != owner:
            self.snapshot = ""
        self.owner = owner

    @dbus.service.method("sh.omp.WindowObserver1", in_signature="", out_signature="s")
    def Snapshot(self):
        return self.snapshot

    @dbus.service.signal("sh.omp.WindowObserver1", signature="s")
    def Refresh(self, destination):
        """Ask KWin to answer the caller directly, not through the layout cache."""

    @dbus.service.method("sh.omp.WindowObserver1", in_signature="", out_signature="", sender_keyword="sender")
    def RequestLayout(self, sender=None):
        self.Refresh(sender)

    @dbus.service.method("sh.omp.WindowObserver1", in_signature="s", out_signature="", sender_keyword="sender")
    def Layout(self, snapshot, sender=None):
        if not self.owner or sender != self.owner:
            raise dbus.exceptions.DBusException("Only KWin can report layouts", name="org.freedesktop.DBus.Error.AccessDenied")
        # An empty payload revokes the layout when the script unloads.
        self.snapshot = snapshot
        if snapshot and not session:
            print(json.dumps(json.loads(snapshot), separators=(",", ":")), flush=True)


if __name__ == "__main__":
    session = sys.argv[1:] == ["--session"]
    if session and os.environ.get("XDG_SESSION_TYPE") != "wayland":
        sys.exit(0)
    DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    observer = Observer(bus)
    name = dbus.service.BusName("sh.omp.WindowObserver", bus=bus, do_not_queue=True)
    try:
        GLib.MainLoop().run()
    except KeyboardInterrupt:
        pass
