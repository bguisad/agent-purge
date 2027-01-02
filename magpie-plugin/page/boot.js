(async () => {
	const status = document.getElementById("boot-status");
	let navigationTimeout;
	try {
		const theme = await magpie.ready;
		const options = (await magpie.options.get()) || {};
		const port = Number(options.port ?? 7791);
		if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("规则服务端口无效");
		const target = new URL(magpie.service || `http://127.0.0.1:${port}/`);
		target.searchParams.set("theme", JSON.stringify(theme));
		navigationTimeout = setTimeout(() => {
			status.textContent = "规则服务暂时未就绪，请刷新页面重试。";
			const retry = document.createElement("button");
			retry.type = "button";
			retry.className = "ghost-btn";
			retry.textContent = "重试连接";
			retry.onclick = () => location.reload();
			status.append(retry);
		}, 10000);
		location.replace(target.href);
	} catch (error) {
		clearTimeout(navigationTimeout);
		status.textContent = `规则服务连接失败，刷新页面后重试。${error.message}`;
		status.className = "status error";
	}
})();
