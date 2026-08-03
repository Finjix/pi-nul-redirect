import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createAssistantMessageEventStream,
	streamSimple as streamOpenAICompletions,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type Context,
	type FetchFunction,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";

const TARGET_PROVIDER = "netease";
const TARGET_API = "openai-completions";
const MAX_BODY_CHARS = 12_000;

type CapturedGatewayResponse = {
	status: number;
	statusText: string;
	url: string;
	headers: Record<string, string>;
	body: string;
};

function safeRequestUrl(input: RequestInfo | URL): string {
	let raw: string;

	if (typeof input === "string") {
		raw = input;
	} else if (input instanceof URL) {
		raw = input.href;
	} else {
		raw = input.url;
	}

	try {
		const url = new URL(raw);
		// Do not expose credentials or query-string API keys in the diagnostic.
		url.username = "";
		url.password = "";
		url.search = "";
		url.hash = "";
		return url.toString();
	} catch {
		return "<unknown>";
	}
}

function collectDiagnosticHeaders(headers: Headers): Record<string, string> {
	const names = [
		"content-type",
		"request-id",
		"x-request-id",
		"x-correlation-id",
		"trace-id",
		"x-trace-id",
		"retry-after",
		"server",
		"date",
		"via",
	];
	const result: Record<string, string> = {};

	for (const name of names) {
		const value = headers.get(name);
		if (value) result[name] = value;
	}

	return result;
}

function truncate(text: string): string {
	if (text.length <= MAX_BODY_CHARS) return text;
	return `${text.slice(0, MAX_BODY_CHARS)}\n... [truncated ${text.length - MAX_BODY_CHARS} chars]`;
}

function extractResponseMessage(body: string, contentType: string | undefined): string {
	const trimmed = body.trim();
	if (!trimmed) return "";

	const looksLikeJson =
		contentType?.toLowerCase().includes("json") || /^[\[{]/.test(trimmed);
	if (looksLikeJson) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (typeof parsed === "object" && parsed !== null) {
				const root = parsed as { message?: unknown; error?: { message?: unknown } };
				if (typeof root.message === "string") return truncate(root.message);
				if (typeof root.error?.message === "string") return truncate(root.error.message);
			}
		} catch {
			// Ignore malformed or non-message gateway bodies.
		}
	}

	return "";
}

function addGatewayDiagnostic(
	event: AssistantMessageEvent,
	response: CapturedGatewayResponse | undefined,
): AssistantMessageEvent {
	if (event.type !== "error" || !response) return event;

	const message = extractResponseMessage(response.body, response.headers["content-type"]);
	if (!message) return event;

	const error: AssistantMessage = {
		...event.error,
		errorMessage: message,
	};

	return { ...event, error };
}

function createDiagnosticFetch(
	baseFetch: FetchFunction,
	setResponse: (response: CapturedGatewayResponse) => void,
): FetchFunction {
	return async (input, init) => {
		const response = await baseFetch(input, init);
		if (response.ok) return response;

		try {
			const body = await response.clone().text();
			setResponse({
				status: response.status,
				statusText: response.statusText,
				url: response.url || safeRequestUrl(input),
				headers: collectDiagnosticHeaders(response.headers),
				body,
			});
		} catch {
			// Diagnostics must never interfere with the original provider request.
		}

		return response;
	};
}

function wrapStreamWithDiagnostics(
	source: AssistantMessageEventStream,
	getResponse: () => CapturedGatewayResponse | undefined,
): AssistantMessageEventStream {
	const wrapped = createAssistantMessageEventStream();

	void (async () => {
		try {
			for await (const event of source) {
				wrapped.push(addGatewayDiagnostic(event, getResponse()));
			}
		} catch {
			// The built-in Pi provider normally converts failures into an error event.
			// If it fails outside that path, end the wrapper without replacing the
			// provider's own error handling.
			wrapped.end();
		}
	})();

	return wrapped;
}

export default function gatewayErrorDetailsExtension(pi: ExtensionAPI): void {
	pi.registerProvider(TARGET_PROVIDER, {
		api: TARGET_API,
		streamSimple(model: Model<typeof TARGET_API>, context: Context, options?: SimpleStreamOptions) {
			if (model.provider !== TARGET_PROVIDER || model.api !== TARGET_API) {
				return streamOpenAICompletions(model, context, options);
			}

			let capturedResponse: CapturedGatewayResponse | undefined;
			const baseFetch = options?.fetch ?? globalThis.fetch;
			const fetchWithDiagnostics = createDiagnosticFetch(baseFetch, (response) => {
				capturedResponse = response;
			});

			const source = streamOpenAICompletions(model, context, {
				...options,
				fetch: fetchWithDiagnostics,
			});

			return wrapStreamWithDiagnostics(source, () => capturedResponse);
		},
	});
}
