// A complete bottom-to-top snapshot lets a listener join on any event. Never
// send captions: document titles are unnecessary for geometry and focus.
function rect({ x, y, width, height }) {
	return { x, y, width, height };
}

function describe(window, revision, activity, closing) {
	return {
		id: String(window.internalId),
		pid: window.pid,
		app: String(window.resourceClass),
		frame: rect(window.frameGeometry),
		client: rect(window.clientGeometry),
		output: window.output?.name,
		minimized: window.minimized,
		revision,
		closing,
		hidden: window.hidden || window.opacity <= 0 ||
			(window.activities.length > 0 && !window.activities.includes(activity)),
		excluded: window.excludeFromCapture !== false,
		desktops: window.desktops.map(desktop => desktop.id),
	};
}

