import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { useEditor } from "@/hooks/use-editor";
import { aiClient } from "@/lib/ai-client";
import { getApiKey } from "@/lib/api-keys";
import { processMediaAssets } from "@/lib/media/processing";
import { buildVideoElement } from "@/lib/timeline/element-utils";
import {
	VIDEO_ASPECT_RATIOS,
	getModelById,
	isProviderKeyRequired,
	type VideoGenMode,
} from "@/lib/video-gen/video-gen-types";
import { getComfyUIUrl, getComfyUIWorkflow } from "@/lib/video-gen/comfyui-provider";
import type { VideoGenRequest, } from "@/types/ai";

export type VideoGenStatus = "idle" | "enhancing" | "generating" | "polling" | "done" | "error";

export interface VideoGenJob {
	id: string;
	model: string;
	provider: string;
	prompt: string;
	mode: VideoGenMode;
	status: "processing" | "completed" | "failed";
	videoUrl?: string;
	error?: string;
	createdAt: number;
}

export interface UseVideoGenerationReturn {
	status: VideoGenStatus;
	progress: number;
	currentJob: VideoGenJob | null;
	jobs: VideoGenJob[];
	error: string | null;
	selectedModel: string;
	selectedAspectRatio: string;
	duration: number;
	genMode: VideoGenMode;
	imageUrl: string;
	setSelectedModel: (m: string) => void;
	setSelectedAspectRatio: (r: string) => void;
	setDuration: (d: number) => void;
	setGenMode: (m: VideoGenMode) => void;
	setImageUrl: (u: string) => void;
	generate: (prompt: string) => Promise<void>;
	enhancePrompt: (prompt: string) => Promise<string>;
	addToTimeline: (videoUrl: string) => void;
	clearJob: (jobId: string) => void;
	clearError: () => void;
}

const VIDEO_GEN_JOBS_STORAGE_KEY = "opencut_video_gen_jobs_v1";

function loadSavedJobs(): VideoGenJob[] {
	if (typeof window === "undefined") return [];
	try {
		const raw = localStorage.getItem(VIDEO_GEN_JOBS_STORAGE_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.slice(0, 20) : [];
	} catch {
		return [];
	}
}

export function useVideoGeneration(): UseVideoGenerationReturn {
	const editor = useEditor();
	const [status, setStatus] = useState<VideoGenStatus>("idle");
	const [progress, setProgress] = useState(0);
	const [currentJob, setCurrentJob] = useState<VideoGenJob | null>(null);
	const [jobs, setJobs] = useState<VideoGenJob[]>(() => loadSavedJobs());

	useEffect(() => {
		try {
			const completed = jobs.filter((j) => j.status === "completed" && j.videoUrl).slice(0, 20);
			localStorage.setItem(VIDEO_GEN_JOBS_STORAGE_KEY, JSON.stringify(completed));
		} catch {
			// ignore storage quota errors
		}
	}, [jobs]);
	const [error, setError] = useState<string | null>(null);
	const [selectedModel, setSelectedModel] = useState("runway-gen3-alpha");
	const [selectedAspectRatio, setSelectedAspectRatio] = useState("16:9");
	const [duration, setDuration] = useState(5);
	const [genMode, setGenMode] = useState<VideoGenMode>("text-to-video");
	const [imageUrl, setImageUrl] = useState("");
	const cancelRef = useRef(false);

	const model = getModelById(selectedModel);
	const _provider = model?.provider || "replicate";

	const generate = useCallback(
		async (prompt: string) => {
			if (!prompt.trim()) return;

			const m = getModelById(selectedModel);
			if (!m) {
				setError("Invalid model selected");
				return;
			}

			if (isProviderKeyRequired(m.provider)) {
				const config = getProviderKeyConfig(m.provider);
				const key = getApiKey(config.localStorageKey);
				if (!key) {
					setError(`${config.label} API key not configured. Add it in Settings > API Keys.`);
					return;
				}
			}

			setStatus("generating");
			setProgress(0);
			setError(null);
			cancelRef.current = false;

			const ar = VIDEO_ASPECT_RATIOS.find((r) => r.id === selectedAspectRatio) || VIDEO_ASPECT_RATIOS[0];

			const request: VideoGenRequest = {
				prompt,
				duration,
				width: ar.width,
				height: ar.height,
				provider: m.provider as VideoGenRequest["provider"],
				model: m.id,
				mode: genMode,
				imageUrl: genMode === "image-to-video" ? imageUrl : undefined,
				...(m.provider === "comfyui"
					? {
							comfyuiUrl: getComfyUIUrl(),
							comfyuiWorkflow: getComfyUIWorkflow(m.id),
						}
					: {}),
			};

			try {
				const result = await aiClient.generateVideo(request);

				const job: VideoGenJob = {
					id: result.jobId || `local-${Date.now()}`,
					model: m.id,
					provider: m.provider,
					prompt,
					mode: genMode,
					status: "processing",
					createdAt: Date.now(),
				};
				setCurrentJob(job);
				setJobs((prev) => [job, ...prev]);

				if (result.status === "completed" && result.videoUrl) {
					const completed = { ...job, status: "completed" as const, videoUrl: result.videoUrl };
					setCurrentJob(completed);
					setJobs((prev) => prev.map((j) => (j.id === job.id ? completed : j)));
					setStatus("done");
					return;
				}

				if (result.status === "failed") {
					const failed = { ...job, status: "failed" as const, error: result.error || "Generation failed" };
					setCurrentJob(failed);
					setJobs((prev) => prev.map((j) => (j.id === job.id ? failed : j)));
					setStatus("error");
					setError(failed.error);
					return;
				}

				setStatus("polling");

				const jobId = result.jobId;
				if (!jobId) {
					setStatus("error");
					setError("No job ID returned");
					return;
				}

				const maxPolls = 120;
				for (let i = 0; i < maxPolls; i++) {
					if (cancelRef.current) {
						setStatus("idle");
						return;
					}

					await new Promise((r) => setTimeout(r, 3000));
					setProgress(Math.round(((i + 1) / maxPolls) * 100));

					const pollResult = await aiClient.getVideoJob(jobId, m.provider);

					if (pollResult.status === "completed" && pollResult.videoUrl) {
						const resolvedUrl = pollResult.videoUrl.startsWith("/")
							? `${aiClient.getBaseUrl().replace(/\/$/, "")}${pollResult.videoUrl}`
							: pollResult.videoUrl;
						const completed = { ...job, status: "completed" as const, videoUrl: resolvedUrl };
						setCurrentJob(completed);
						setJobs((prev) => prev.map((j) => (j.id === job.id ? completed : j)));
						setStatus("done");
						return;
					}

					if (pollResult.status === "failed") {
						const failed = { ...job, status: "failed" as const, error: pollResult.error || "Generation failed" };
						setCurrentJob(failed);
						setJobs((prev) => prev.map((j) => (j.id === job.id ? failed : j)));
						setStatus("error");
						setError(failed.error);
						return;
					}
				}

				setStatus("error");
				setError("Generation timed out");
			} catch (err) {
				setStatus("error");
				setError(err instanceof Error ? err.message : "Video generation failed");
			}
		},
		[selectedModel, selectedAspectRatio, duration, genMode, imageUrl],
	);

	const enhancePrompt = useCallback(async (prompt: string): Promise<string> => {
		try {
			const result = await aiClient.generateVideoPrompt("", prompt, "cinematic");
			return result.prompt || prompt;
		} catch {
			return prompt;
		}
	}, []);

	const addToTimeline = useCallback(
		async (videoUrl: string) => {
			const m = getModelById(selectedModel);
			const project = editor.project.getActive();
			if (!project) {
				toast.error("アクティブなプロジェクトが見つかりません。");
				return;
			}

			const toastId = toast.loading("動画をタイムラインに追加しています...");
			try {
				const resolvedUrl = videoUrl.startsWith("/")
					? `${aiClient.getBaseUrl().replace(/\/$/, "")}${videoUrl}`
					: videoUrl;

				const res = await fetch(resolvedUrl);
				if (!res.ok) {
					throw new Error(`動画の取得に失敗しました (HTTP ${res.status})`);
				}
				const blob = await res.blob();
				const safeModel = (m?.id || "ai-video").replace(/[^a-zA-Z0-9_-]/g, "_");
				const ext = blob.type.includes("webm") ? "webm" : "mp4";
				const file = new File([blob], `${safeModel}_${Date.now()}.${ext}`, {
					type: blob.type || "video/mp4",
				});

				const processed = await processMediaAssets({ files: [file] });
				const asset = processed[0];
				if (!asset) {
					throw new Error("動画メタデータの解析に失敗しました。");
				}

				const mediaId = await editor.media.addMediaAsset({
					projectId: project.metadata.id,
					asset: {
						...asset,
						name: `AI Video — ${m?.name || "Generated"}`,
					},
				});

				const startTime = editor.playback.getCurrentTime();
				const clipDuration = asset.duration || duration;
				const element = buildVideoElement({
					mediaId,
					name: `AI Video — ${m?.name || "Generated"}`,
					duration: clipDuration,
					startTime,
				});

				editor.timeline.insertElement({
					element,
					placement: { mode: "auto" },
				});

				toast.success("タイムラインに追加しました！", { id: toastId });
			} catch (err) {
				console.error("Failed to add generated video to timeline:", err);
				toast.error(
					err instanceof Error ? err.message : "タイムラインへの追加に失敗しました",
					{ id: toastId },
				);
			}
		},
		[editor, selectedModel, duration],
	);

	const clearJob = useCallback((jobId: string) => {
		setJobs((prev) => prev.filter((j) => j.id !== jobId));
	}, []);

	const clearError = useCallback(() => {
		setError(null);
		setStatus("idle");
	}, []);

	return {
		status, progress, currentJob, jobs, error,
		selectedModel, selectedAspectRatio, duration, genMode, imageUrl,
		setSelectedModel, setSelectedAspectRatio, setDuration, setGenMode, setImageUrl,
		generate, enhancePrompt, addToTimeline, clearJob, clearError,
	};
}

// Audit finding H-3: provider keys are read from the user's localStorage
// entry only. The previous NEXT_PUBLIC_* env fallbacks inlined those secrets
// into the browser bundle for every visitor to scrape.
function getProviderKeyConfig(provider: string): { localStorageKey: string; label: string } {
	switch (provider) {
		case "replicate": return { localStorageKey: "replicate", label: "Replicate" };
		case "seedance": return { localStorageKey: "seedance", label: "Seedance" };
		case "stability": return { localStorageKey: "stability", label: "Stability AI" };
		case "luma": return { localStorageKey: "luma", label: "Luma AI" };
		default: return { localStorageKey: "", label: "" };
	}
}
