// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasInteractionProvider } from "../../canvas/canvasInteraction";
import { useTransferStore } from "../../store/transferStore";
import { useInkStore } from "../../store/useInkStore";
import { InkPdfRangeTransport } from "../inkPdfRangeTransport";
import { type PdfSource, PdfWorkspace } from "../PdfWorkspace";
import { loadPdf } from "../pdfLoader";

vi.mock("../pdfLoader", () => ({ loadPdf: vi.fn() }));
vi.mock("../PdfPageFrame", () => ({
	PdfPageFrame: ({ pdf }: { pdf: { label: string } }) => (
		<div data-testid="pdf-page">{pdf.label}</div>
	),
}));

const mockLoadPdf = vi.mocked(loadPdf);
const noop = () => undefined;
const openError = "无法打开 PDF，请重新选择文件。";
const streamError = "云端连接中断，部分页面暂时无法加载";
let mount: HTMLDivElement;
let root: Root;

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

function makeTask(label: string, firstPageReady = Promise.resolve()) {
	const getPage = async () => {
		await firstPageReady;
		return { getViewport: () => ({ width: 400, height: 540 }) };
	};
	const task = {
		promise: Promise.resolve({ numPages: 1, getPage, label }),
		destroy: vi.fn(async () => {}),
	};
	return task as unknown as ReturnType<typeof loadPdf>;
}

function makeSource(fallbackDownload?: PdfSource["fallbackDownload"]) {
	const rangeTransport = new InkPdfRangeTransport(
		2,
		async () => {
			throw Object.assign(new Error("Temporary edge failure"), { status: 503 });
		},
		{ maxRetries: 0 },
	);
	return {
		id: "cloud-pdf",
		name: "Cloud PDF",
		rangeTransport,
		fallbackDownload,
	};
}

async function render(source: PdfSource, readOnly = true) {
	await act(() =>
		root.render(
			<CanvasInteractionProvider onOpenPdf={noop}>
				<PdfWorkspace
					source={source}
					zoom={1}
					setZoom={noop}
					registerFit={noop}
					onOpen={noop}
					readOnly={readOnly}
					embeddedInMultiPane
				/>
			</CanvasInteractionProvider>,
		),
	);
}

function failRange(transport: unknown) {
	if (!(transport instanceof InkPdfRangeTransport))
		throw new Error("Expected a streaming transport");
	transport.requestDataRange(0, 1);
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	mockLoadPdf.mockReset();
	useInkStore.setState(useInkStore.getInitialState(), true);
	useTransferStore.getState().resetTransferStore();
	mount = document.body.appendChild(document.createElement("div"));
	root = createRoot(mount);
});

afterEach(async () => {
	await act(() => root.unmount());
	await useInkStore.getState().flushPersistence();
	mount.remove();
	vi.unstubAllGlobals();
});

it("keeps the displayed pages when fallback fails and reconnects with a fresh range transport", async () => {
	const download = deferred<Uint8Array>();
	const fallback = vi.fn(() => download.promise);
	const source = makeSource(fallback);
	const first = makeTask("streamed page");
	const reconnecting = deferred<void>();
	const second = makeTask("reconnected page", reconnecting.promise);
	mockLoadPdf.mockReturnValueOnce(first).mockReturnValueOnce(second);

	await render(source);
	const viewport = mount.querySelector(".pdf-workspace");
	expect(viewport?.querySelector('[data-testid="pdf-page"]')?.textContent).toBe(
		"streamed page",
	);
	const initialTransport = mockLoadPdf.mock.calls[0][0];
	expect(initialTransport).not.toBe(source.rangeTransport);

	await act(() => failRange(initialTransport));
	expect(fallback).toHaveBeenCalledOnce();
	expect(first.destroy).not.toHaveBeenCalled();
	expect(mount.querySelector(".pdf-workspace")).toBe(viewport);
	await act(() => download.reject(new Error("Download timed out")));

	const alert = viewport?.querySelector(
		'.pdf-scroll-stage .pdf-stream-reconnect[role="alert"]',
	);
	expect(alert?.textContent).toContain(streamError);
	const reconnect = alert?.querySelector("button");
	expect(reconnect?.textContent).toBe("重新连接");
	expect(mount.querySelector(".pdf-workspace")).toBe(viewport);
	expect(first.destroy).not.toHaveBeenCalled();
	expect(mount.textContent).not.toContain(openError);
	expect(useTransferStore.getState().pdfOpenError?.message).toBe(streamError);

	await act(() => reconnect?.click());
	const nextTransport = mockLoadPdf.mock.calls[1][0];
	expect(nextTransport).toBeInstanceOf(InkPdfRangeTransport);
	expect(nextTransport).not.toBe(initialTransport);
	expect(nextTransport).not.toBe(source.rangeTransport);
	expect(first.destroy).not.toHaveBeenCalled();
	expect(mount.querySelector(".pdf-workspace")).toBe(viewport);

	await act(() => reconnecting.resolve());
	expect(mount.querySelector(".pdf-workspace")).toBe(viewport);
	expect(viewport?.querySelector('[data-testid="pdf-page"]')?.textContent).toBe(
		"reconnected page",
	);
	expect(viewport?.querySelector(".pdf-stream-reconnect")).toBeNull();
	expect(useTransferStore.getState().pdfOpenError).toBeNull();
	expect(first.destroy).toHaveBeenCalledOnce();
	expect(second.destroy).not.toHaveBeenCalled();
});

it("keeps the displayed task alive until the downloaded replacement can show its first page", async () => {
	const download = deferred<Uint8Array>();
	const pageReady = deferred<void>();
	const source = makeSource(() => download.promise);
	const first = makeTask("streamed page");
	const replacement = makeTask("downloaded page", pageReady.promise);
	mockLoadPdf.mockReturnValueOnce(first).mockReturnValueOnce(replacement);

	await render(source);
	const viewport = mount.querySelector(".pdf-workspace");
	await act(() => failRange(mockLoadPdf.mock.calls[0][0]));
	await act(() => download.resolve(new Uint8Array([1, 2])));
	expect(mockLoadPdf.mock.calls[1][0]).toBeInstanceOf(Uint8Array);
	expect(first.destroy).not.toHaveBeenCalled();
	expect(viewport?.querySelector('[data-testid="pdf-page"]')?.textContent).toBe(
		"streamed page",
	);

	await act(() => pageReady.resolve());
	expect(mount.querySelector(".pdf-workspace")).toBe(viewport);
	expect(viewport?.querySelector('[data-testid="pdf-page"]')?.textContent).toBe(
		"downloaded page",
	);
	expect(first.destroy).toHaveBeenCalledOnce();
	expect(replacement.destroy).not.toHaveBeenCalled();
});

it.each([true, false])(
	"offers reconnect when opening fails (readOnly: %s)",
	async (readOnly) => {
		const fallback = vi.fn().mockRejectedValue(new Error("Download timed out"));
		const source = makeSource(fallback);
		const pageReady = deferred<void>();
		mockLoadPdf.mockReturnValueOnce(
			makeTask("initial page", pageReady.promise),
		);
		mockLoadPdf.mockReturnValueOnce(makeTask("reconnected page"));

		await render(source, readOnly);
		await act(() => failRange(mockLoadPdf.mock.calls[0][0]));

		expect(fallback).toHaveBeenCalledOnce();
		expect(mount.querySelector('.pdf-empty [role="alert"]')?.textContent).toBe(
			"云端 PDF 连接中断，请重试连接。",
		);
		expect(mount.textContent).not.toContain(openError);
		const reconnect = mount.querySelector<HTMLButtonElement>(
			".pdf-empty button.pdf-open-button",
		);
		expect(reconnect?.textContent).toBe("重新连接");
		const open = [...mount.querySelectorAll(".pdf-empty button")].find(
			(button) => button.textContent?.trim() === "打开 PDF",
		);
		expect(Boolean(open)).toBe(!readOnly);
		expect(open?.classList.contains("pdf-open-button")).not.toBe(true);

		await act(() => reconnect?.click());
		expect(
			mount.querySelector('.pdf-workspace [data-testid="pdf-page"]')
				?.textContent,
		).toBe("reconnected page");
		expect(mount.querySelector('[role="alert"]')).toBeNull();
	},
);
