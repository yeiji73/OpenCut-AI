import { useCallback, useEffect, useRef, useState } from "react";

// ----- Types -----

export type ServiceHealthStatus = "running" | "stopped" | "error";

export interface ServiceHealth {
	status: ServiceHealthStatus;
	detail?: string;
	model_loaded?: boolean;
	model_installed?: boolean;
	model_size?: string;
	model_name?: string;
	install_command?: string;
	models?: { name: string; size: number; modified_at: string }[];
	version?: string;
	[key: string]: unknown;
}

export interface AllServicesHealth {
	backend: ServiceHealth;
	ollama: ServiceHealth;
	whisper: ServiceHealth;
	tts: ServiceHealth;
	image: ServiceHealth;
}

// ----- Service URLs -----

export const SERVICE_URLS = {
	backend: process.env.NEXT_PUBLIC_AI_BACKEND_URL || "http://localhost:8420",
	ollama: process.env.NEXT_PUBLIC_OLLAMA_URL || "http://localhost:11434",
	whisper: process.env.NEXT_PUBLIC_WHISPER_SERVICE_URL || "http://localhost:8421",
	tts: process.env.NEXT_PUBLIC_TTS_SERVICE_URL || "http://localhost:8422",
	image: process.env.NEXT_PUBLIC_IMAGE_SERVICE_URL || "http://localhost:8423",
} as const;

export type ServiceName = keyof typeof SERVICE_URLS;

// ----- Docker commands -----

export const SERVICE_DOCKER_COMMANDS: Record<ServiceName, string> = {
	backend: "docker compose up -d ai-backend",
	ollama: "docker compose up -d ollama",
	whisper: "docker compose up -d whisper-service",
	tts: "docker compose up -d tts-service",
	image: "docker compose up -d image-service",
};

// ----- Timeout helper -----

/**
 * Fetch wrapper using AbortController instead of AbortSignal.timeout()
 * to avoid unhandled Runtime TimeoutError reports in Next.js dev overlay
 * and browser extensions that wrap window.fetch.
 */
async function fetchWithTimeout(
	input: RequestInfo | URL,
	timeoutMs: number,
	init?: RequestInit,
): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		return await fetch(input, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
	}
}

// ----- Health check function -----

export async function checkServiceHealth(baseUrl: string): Promise<ServiceHealth> {
	try {
		const url = baseUrl.endsWith("/health") ? baseUrl : `${baseUrl}/health`;
		const resp = await fetchWithTimeout(url, 8000);
		if (!resp.ok) return { status: "error", detail: `HTTP ${resp.status}` };
		const data = await resp.json();

		// Normalize the response — services return different shapes
		const result: ServiceHealth = { status: "running" };

		// Extract model_loaded and model_installed from nested structures
		if (data.model && typeof data.model === "object") {
			result.model_loaded = data.model.loaded === true;
			result.model_installed = data.model.installed !== false; // true if not explicitly false
			result.model_size = data.model.model_size ?? data.model.model_name;
			result.model_name = data.model.model_name ?? data.model.model_size;
		}
		// Image service returns models.diffusion.loaded
		if (data.models && typeof data.models === "object" && data.models.diffusion) {
			result.model_loaded = data.models.diffusion.loaded === true;
			result.model_installed = data.models.diffusion.installed !== false;
			result.model_name = data.models.diffusion.model_name;
		}

		// Install command hint (shown when deps aren't installed)
		if (data.install_command) {
			result.install_command = data.install_command;
		}

		// Copy service name and version if present
		if (data.service) result.detail = data.service;
		if (data.version) result.version = data.version;
		// Keep supported_languages for TTS
		if (data.supported_languages) {
			(result as Record<string, unknown>).supported_languages = data.supported_languages;
		}

		return result;
	} catch {
		return { status: "stopped", detail: "Not reachable" };
	}
}

// Ollama uses a different health endpoint
async function checkOllamaHealth(): Promise<ServiceHealth> {
	try {
		// Ollama root endpoint returns 200 when running
		const resp = await fetchWithTimeout(SERVICE_URLS.ollama, 5000);
		if (!resp.ok) return { status: "error", detail: `HTTP ${resp.status}` };

		// Also fetch models list
		try {
			const tagsResp = await fetchWithTimeout(`${SERVICE_URLS.ollama}/api/tags`, 5000);
			if (tagsResp.ok) {
				const tagsData = await tagsResp.json();
				return { status: "running", models: tagsData.models ?? [] };
			}
		} catch {
			// Models list failed but ollama is running
		}

		return { status: "running" };
	} catch {
		return { status: "stopped", detail: "Not reachable" };
	}
}

// ----- Proxied health check via AI backend -----

/**
 * Fetch all service health from the AI backend's /services/health endpoint.
 * This avoids cross-origin issues since only the backend needs to be reachable.
 */
async function checkAllViaBackend(
	previous?: AllServicesHealth,
): Promise<AllServicesHealth> {
	const backendUrl = SERVICE_URLS.backend;
	try {
		const resp = await fetchWithTimeout(`${backendUrl}/services/health`, 20_000);
		if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
		const data = await resp.json();

		const toHealth = (entry: Record<string, unknown> | undefined): ServiceHealth => {
			if (!entry || typeof entry !== "object") return { status: "stopped" };
			return entry as ServiceHealth;
		};

		return {
			backend: toHealth(data.backend),
			ollama: toHealth(data.ollama),
			whisper: toHealth(data.whisper),
			tts: toHealth(data.tts),
			image: toHealth(data.image),
		};
	} catch (error) {
		// If backend timed out while busy (e.g. during video/LLM work), keep the
		// previous healthy snapshot instead of firing direct cross-origin fetches
		// that trigger CORS/Failed-to-fetch errors in the browser.
		if (
			error instanceof Error &&
			error.name === "AbortError" &&
			previous?.backend.status === "running"
		) {
			return previous;
		}

		// Backend itself is not reachable — return stopped without hammering
		// cross-origin microservices directly from the browser (which fails CORS
		// on Ollama and produces noisy dev-overlay Runtime TypeErrors).
		return {
			backend: { status: "stopped", detail: "Not reachable" },
			ollama: previous?.ollama ?? { status: "stopped", detail: "Not reachable" },
			whisper: previous?.whisper ?? { status: "stopped", detail: "Not reachable" },
			tts: previous?.tts ?? { status: "stopped", detail: "Not reachable" },
			image: previous?.image ?? { status: "stopped", detail: "Not reachable" },
		};
	}
}

// ----- Hook -----

const POLL_INTERVAL = 30_000;

export function useServiceHealth(pollEnabled = true) {
	const [services, setServices] = useState<AllServicesHealth>({
		backend: { status: "stopped" },
		ollama: { status: "stopped" },
		whisper: { status: "stopped" },
		tts: { status: "stopped" },
		image: { status: "stopped" },
	});
	const [isChecking, setIsChecking] = useState(false);
	const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
	const servicesRef = useRef<AllServicesHealth>(services);
	servicesRef.current = services;

	const checkAll = useCallback(async () => {
		setIsChecking(true);
		try {
			const result = await checkAllViaBackend(servicesRef.current);
			setServices(result);
		} finally {
			setIsChecking(false);
		}
	}, []);

	useEffect(() => {
		checkAll();

		if (pollEnabled) {
			intervalRef.current = setInterval(checkAll, POLL_INTERVAL);
			return () => {
				if (intervalRef.current) clearInterval(intervalRef.current);
			};
		}
	}, [checkAll, pollEnabled]);

	const loadModel = useCallback(async (
		service: "whisper" | "tts" | "image",
		options?: { model_name?: string; model_size?: string },
	) => {
		const url = SERVICE_URLS[service];
		const params = new URLSearchParams();
		if (options?.model_name) params.set("model_name", options.model_name);
		if (options?.model_size) params.set("model_size", options.model_size);
		const queryString = params.toString();
		const loadUrl = queryString ? `${url}/load?${queryString}` : `${url}/load`;

		let resp: Response;
		try {
			resp = await fetchWithTimeout(loadUrl, 300_000, {
				method: "POST",
			});
		} catch (error) {
			throw new Error(
				`Cannot reach ${service} service at ${url}. Make sure it is running.`,
			);
		}
		if (!resp.ok) {
			let detail = "";
			try {
				const body = await resp.json();
				detail = body.detail ?? body.error ?? body.message ?? "";
			} catch {
				detail = await resp.text().catch(() => "");
			}

			if (resp.status === 501) {
				throw new Error(
					detail || `${service} dependencies are not installed. Check the service logs.`,
				);
			}
			throw new Error(detail || `Failed to load model (HTTP ${resp.status})`);
		}
		const data = await resp.json().catch(() => ({}));

		// Wait briefly for the service to update its internal state
		await new Promise((resolve) => setTimeout(resolve, 1500));

		// Re-check health to confirm model is actually loaded
		const health = await checkServiceHealth(url);
		setServices((prev) => ({ ...prev, [service]: health }));
		return { ...data, verified: health.model_loaded === true };
	}, []);

	const verifyModel = useCallback(async (service: "whisper" | "tts" | "image"): Promise<{
		isLoaded: boolean;
		detail?: string;
	}> => {
		const url = SERVICE_URLS[service];
		const health = await checkServiceHealth(url);
		setServices((prev) => ({ ...prev, [service]: health }));

		if (health.status !== "running") {
			return { isLoaded: false, detail: "Service is not running" };
		}
		if (!health.model_loaded) {
			return {
				isLoaded: false,
				detail: health.model_installed === false
					? "Model dependencies are not installed. Try re-downloading."
					: "Model is not loaded. Try loading it again.",
			};
		}
		return { isLoaded: true };
	}, []);

	const testModel = useCallback(async (service: "whisper" | "tts" | "image"): Promise<{
		ok: boolean;
		message?: string;
	}> => {
		const url = SERVICE_URLS[service];
		try {
			const resp = await fetchWithTimeout(`${url}/test`, 60_000, {
				method: "POST",
			});
			if (!resp.ok) {
				let detail = "";
				try {
					const body = await resp.json();
					detail = body.detail ?? body.message ?? "";
				} catch {
					detail = await resp.text().catch(() => "");
				}
				return { ok: false, message: detail || `Test failed (HTTP ${resp.status})` };
			}
			const data = await resp.json().catch(() => ({}));
			return { ok: true, message: data.message ?? "Model is working correctly." };
		} catch {
			return { ok: false, message: `Cannot reach ${service} service at ${url}.` };
		}
	}, []);

	return { services, isChecking, checkAll, loadModel, verifyModel, testModel };
}
