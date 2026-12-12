import { aiClient } from "@/lib/ai-client";
import type { VideoModel } from "@/lib/video-gen/video-gen-types";

const STORAGE_URL_KEY = "opencut_custom_comfyui_url";
const STORAGE_WORKFLOW_PREFIX = "opencut_custom_comfyui_workflow_";

export const DEFAULT_COMFYUI_URL = "http://127.0.0.1:8188";

export const COMFYUI_VIDEO_MODELS: VideoModel[] = [
	{
		id: "ltx-2.5-comfyui",
		name: "LTX-2.5 (ComfyUI)",
		provider: "comfyui",
		description:
			"Lightricks LTX-2.5 (22B Audio+Video) via local Stability Matrix or Colab ComfyUI",
		maxDuration: 10,
		supportedModes: ["text-to-video", "image-to-video"],
		aspectRatios: ["16:9", "9:16", "1:1"],
		costLabel: "Free (ComfyUI)",
	},
	{
		id: "ltx-2.3-t2v-comfyui",
		name: "LTX-2.3 T2V (ComfyUI)",
		provider: "comfyui",
		description:
			"Lightricks LTX-2.3 Text-to-Video via local Stability Matrix ComfyUI workflow",
		maxDuration: 10,
		supportedModes: ["text-to-video"],
		aspectRatios: ["16:9", "9:16", "1:1"],
		costLabel: "Free (ComfyUI)",
	},
	{
		id: "minimax-h3-comfyui",
		name: "MiniMax H3 (ComfyUI)",
		provider: "comfyui",
		description:
			"MiniMax H3 (Hailuo 03, up to 2K + 32kHz audio) via ComfyUI open-weight workflow",
		maxDuration: 15,
		supportedModes: ["text-to-video", "image-to-video"],
		aspectRatios: ["16:9", "9:16", "1:1"],
		costLabel: "Free (ComfyUI)",
	},
];

export function getComfyUIUrl(): string {
	if (typeof window === "undefined") return DEFAULT_COMFYUI_URL;
	return localStorage.getItem(STORAGE_URL_KEY) || DEFAULT_COMFYUI_URL;
}

export function setComfyUIUrl(url: string): void {
	if (typeof window === "undefined") return;
	localStorage.setItem(STORAGE_URL_KEY, url.trim() || DEFAULT_COMFYUI_URL);
}

export function getComfyUIWorkflow(modelId: string): string {
	if (typeof window === "undefined") return "";
	return localStorage.getItem(`${STORAGE_WORKFLOW_PREFIX}${modelId}`) || "";
}

export function setComfyUIWorkflow(modelId: string, workflowJson: string): void {
	if (typeof window === "undefined") return;
	localStorage.setItem(`${STORAGE_WORKFLOW_PREFIX}${modelId}`, workflowJson);
}

export interface ComfyUITestResult {
	connected: boolean;
	url: string;
	devices?: string[];
	comfyuiVersion?: string;
	error?: string;
}

export async function testComfyUIConnection(
	comfyuiUrl: string,
): Promise<ComfyUITestResult> {
	const base = aiClient.getBaseUrl().replace(/\/$/, "");
	const res = await fetch(`${base}/api/video/comfyui/test`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ comfyuiUrl }),
	});
	if (!res.ok) {
		return {
			connected: false,
			url: comfyuiUrl,
			error: `Backend error: HTTP ${res.status}`,
		};
	}
	return (await res.json()) as ComfyUITestResult;
}
