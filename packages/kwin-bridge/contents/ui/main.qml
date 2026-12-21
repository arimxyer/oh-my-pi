import QtQuick
import org.kde.kwin
import org.kde.plasma.workspace.dbus as DBus
import "../code/layout.js" as Layout

Item {
    id: root
    property string previous: ""
    property var revisions: new Map()

    DBus.DBusServiceWatcher {
        id: receiver
        busType: DBus.BusType.Session
        watchedService: "sh.omp.WindowObserver"
        onRegisteredChanged: {
            root.previous = ""
            root.schedule()
        }
    }

    // A capture needs a live stacking order, even when no change signal fired.
    // Reply only to the originating connection, never to an activatable name.
    DBus.SignalWatcher {
        busType: DBus.BusType.Session
        service: receiver.watchedService
        path: "/Observer"
        iface: "sh.omp.WindowObserver1"
        function dbusRefresh(destination) {
            const address = String(destination)
            if (address.startsWith(":")) root.send(root.layout(true), address)
        }
    }

    function send(payload, destination = receiver.watchedService) {
        // The one-shot native recipient does not export an introspection service.
        DBus.SessionBus.asyncCall({service: destination, path: "/Observer",
            iface: "sh.omp.WindowObserver1", member: "Layout", signature: "(s)", arguments: [payload]})
    }

    function schedule() {
        // Coalesce synchronous changes from tiling scripts before reading geometry.
        if (receiver.registered) Qt.callLater(root.publish)
    }

    function layout(forCapture = false) {
        // Keep closing surfaces in their actual stacking slots for live crop
        // checks. They must never reappear in the receiver's window list.
        const live = new Set(Workspace.windows)
        const activity = Workspace.currentActivity
        return JSON.stringify({
            activity,
            outputs: Workspace.screens.map(screen => Object.assign(Layout.rect(screen.geometry), { name: screen.name })),
            desktop: Workspace.currentDesktop.id,
            active: live.has(Workspace.activeWindow) ? String(Workspace.activeWindow.internalId) : null,
            windows: Workspace.stackingOrder.filter(w => forCapture || live.has(w))
                .map(w => Layout.describe(w, revisions.get(w) ?? 0, activity, !live.has(w) || w.deleted))
        })
    }

    function publish() {
        if (!receiver.registered) return
        const snapshot = layout()
        if (snapshot === previous) return
        send(snapshot)
        previous = snapshot
    }

    Connections {
        target: Workspace
        function onWindowAdded(window) {
            root.watch(window)
            root.schedule()
        }
        function onWindowRemoved(window) {
            root.revisions.delete(window)
            root.schedule()
        }
        function onCurrentActivityChanged() { root.schedule() }
        function onScreensChanged() { root.schedule() }
        function onWindowActivated() { root.schedule() }
        function onCurrentDesktopChanged() { root.schedule() }
    }

    // Workspace.windows is not a bindable model. Subscribe when each window
    // arrives; Qt disconnects the signal handlers when either object dies.
    function watch(window) {
        revisions.set(window, 0)
        // A window can move away and back between the two capture checks.
        const changed = () => {
            if (!revisions.has(window)) return
            revisions.set(window, revisions.get(window) + 1)
            root.schedule()
        }
        window.frameGeometryChanged.connect(changed)
        window.clientGeometryChanged.connect(changed)
        window.outputChanged.connect(changed)
        window.minimizedChanged.connect(changed)
        window.desktopsChanged.connect(changed)
        window.activitiesChanged.connect(changed)
        window.hiddenChanged.connect(changed)
        window.excludeFromCaptureChanged?.connect(changed)
    }

    Component.onCompleted: {
        Workspace.windows.forEach(watch)
        schedule()
    }
    Component.onDestruction: if (receiver.registered) send("")
}
