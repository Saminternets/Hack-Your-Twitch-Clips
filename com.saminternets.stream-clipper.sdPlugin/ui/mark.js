// Stream Deck calls this function when the settings panel opens.
window.connectElgatoStreamDeckSocket = (port, uuid, registerEvent, _info, actionInfo) => {
	const { action, payload } = JSON.parse(actionInfo);
	const socket = new WebSocket(`ws://127.0.0.1:${port}`);
	const send = (message) => socket.send(JSON.stringify(message));
	const field = (id) => document.getElementById(id);
	let shared = {};

	field("label").value = payload.settings.label ?? "";

	socket.addEventListener("open", () => {
		send({ event: registerEvent, uuid });
		send({ event: "getGlobalSettings", context: uuid });
	});

	socket.addEventListener("message", ({ data }) => {
		const message = JSON.parse(data);
		if (message.event !== "didReceiveGlobalSettings") return;
		shared = message.payload.settings;
		field("port").value = shared.port ?? "";
		field("password").value = shared.password ?? "";
	});

	field("label").addEventListener("change", (ev) => {
		send({ event: "setSettings", action, context: uuid, payload: { ...payload.settings, label: ev.target.value } });
	});

	for (const id of ["port", "password"]) {
		field(id).addEventListener("change", (ev) => {
			shared = { ...shared, [id]: ev.target.value.trim() };
			send({ event: "setGlobalSettings", context: uuid, payload: shared });
		});
	}
};
