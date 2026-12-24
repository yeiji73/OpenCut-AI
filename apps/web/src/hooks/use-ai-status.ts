import { useEffect, useCallback, useRef } from "react";
import { aiClient, AIClientError } from "@/lib/ai-client";
import { useAIStore } from "@/stores/ai-store";
import type { AIErrorType } from "@/types/ai";

const POLL_INTERVAL = 30_000;
const RETRY_INTERVAL = 5_000;
const MAX_TRANSIENT_FAILURES = 2;

function classifyError(error: unknown): { message: string; errorType: AIErrorType } {
	if (error instanceof AIClientError) {
		return { message: error.message, errorType: error.errorType };
	}
	const message = error instanceof Error ? error.message : "Unknown error";
	return { message, errorType: "unknown" };
}

export function useAIStatus() {
	const backendStatus = useAIStore((s) => s.backendStatus);
	const setBackendStatus = useAIStore((s) => s.setBackendStatus);
	const setConnectionError = useAIStore((s) => s.setConnectionError);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const transientFailuresRef = useRef(0);

	const checkStatus = useCallback(async () => {
		try {
			const status = await aiClient.health();
			transientFailuresRef.current = 0;
			setBackendStatus(status);
			return true;
		} catch (error) {
			transientFailuresRef.current += 1;
			const wasConnected = useAIStore.getState().backendStatus?.available ?? false;
			// Ignore a single transient failure while backend is busy (e.g., during video/LLM processing)
			if (!wasConnected || transientFailuresRef.current >= MAX_TRANSIENT_FAILURES) {
				const { message, errorType } = classifyError(error);
				setConnectionError(message, errorType);
			}
			return false;
		}
	}, [setBackendStatus, setConnectionError]);

	useEffect(() => {
		let cancelled = false;

		const scheduleNext = (ok: boolean) => {
			if (cancelled) return;
			const delay = ok ? POLL_INTERVAL : RETRY_INTERVAL;
			timerRef.current = setTimeout(async () => {
				const nextOk = await checkStatus();
				scheduleNext(nextOk);
			}, delay);
		};

		checkStatus().then(scheduleNext);

		return () => {
			cancelled = true;
			if (timerRef.current) {
				clearTimeout(timerRef.current);
			}
		};
	}, [checkStatus]);

	return {
		isConnected: backendStatus?.available ?? false,
		backendStatus,
		error: backendStatus?.error ?? null,
		errorType: backendStatus?.errorType ?? null,
		refresh: checkStatus,
	};
}
