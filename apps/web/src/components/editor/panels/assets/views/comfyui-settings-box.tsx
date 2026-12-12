"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
	getComfyUIUrl,
	getComfyUIWorkflow,
	setComfyUIUrl,
	setComfyUIWorkflow,
	testComfyUIConnection,
	type ComfyUITestResult,
} from "@/lib/video-gen/comfyui-provider";

interface ComfyUISettingsBoxProps {
	modelId: string;
	modelName: string;
}

export function ComfyUISettingsBox({
	modelId,
	modelName,
}: ComfyUISettingsBoxProps) {
	const [url, setUrl] = useState("");
	const [workflow, setWorkflow] = useState("");
	const [testing, setTesting] = useState(false);
	const [testResult, setTestResult] = useState<ComfyUITestResult | null>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		setUrl(getComfyUIUrl());
		setWorkflow(getComfyUIWorkflow(modelId));
		setTestResult(null);
	}, [modelId]);

	const handleUrlChange = (value: string) => {
		setUrl(value);
		setComfyUIUrl(value);
	};

	const handleWorkflowChange = (value: string) => {
		setWorkflow(value);
		setComfyUIWorkflow(modelId, value);
	};

	const handleTest = async () => {
		setTesting(true);
		setTestResult(null);
		try {
			const res = await testComfyUIConnection(url);
			setTestResult(res);
		} catch (err) {
			setTestResult({
				connected: false,
				url,
				error: err instanceof Error ? err.message : "Connection test failed",
			});
		} finally {
			setTesting(false);
		}
	};

	const handleFileLoad = async (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		if (!file) return;
		try {
			const text = await file.text();
			JSON.parse(text); // Validate JSON syntax
			handleWorkflowChange(text);
		} catch {
			setTestResult({
				connected: false,
				url,
				error: "Invalid JSON file. Export via ComfyUI 'Save (API Format)'.",
			});
		} finally {
			if (fileInputRef.current) fileInputRef.current.value = "";
		}
	};

	const hasWorkflow = workflow.trim().length > 0;

	return (
		<div className="rounded border border-primary/20 bg-primary/5 p-2 space-y-2">
			<div className="flex items-center justify-between">
				<span className="text-[9px] font-medium text-primary">
					ComfyUI Settings ({modelName})
				</span>
				<span className="text-[8px] text-muted-foreground">
					{hasWorkflow ? "Workflow Ready" : "Workflow Required"}
				</span>
			</div>

			{/* ComfyUI Server URL */}
			<div className="space-y-1">
				<div className="flex items-center justify-between gap-1">
					<span className="text-[8px] text-muted-foreground">
						ComfyUI Server URL (Stability Matrix or Colab Tunnel)
					</span>
					<div className="flex gap-1">
						<button
							type="button"
							onClick={() => handleUrlChange("http://100.95.172.4:8188")}
							className="rounded border border-border px-1 py-0.5 text-[7px] text-muted-foreground hover:text-foreground hover:border-primary/40"
						>
							RTX 4070 Ti
						</button>
						<button
							type="button"
							onClick={() => handleUrlChange("http://127.0.0.1:8188")}
							className="rounded border border-border px-1 py-0.5 text-[7px] text-muted-foreground hover:text-foreground hover:border-primary/40"
						>
							Local
						</button>
					</div>
				</div>
				<div className="flex gap-1">
					<input
						type="url"
						value={url}
						onChange={(e) => handleUrlChange(e.target.value)}
						placeholder="http://127.0.0.1:8188"
						className="flex-1 rounded border bg-background px-2 py-1 text-[9px] outline-none focus:ring-1 focus:ring-ring"
					/>
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="h-6 px-2 text-[8px]"
						onClick={handleTest}
						disabled={testing}
					>
						{testing ? "Testing..." : "Test"}
					</Button>
				</div>
				{testResult && (
					<p
						className={`text-[8px] ${
							testResult.connected ? "text-green-500" : "text-red-500"
						}`}
					>
						{testResult.connected
							? `Connected (${testResult.devices?.join(", ") || "ComfyUI OK"})`
							: `Failed: ${testResult.error || "Unreachable"}`}
					</p>
				)}
			</div>

			{/* API Workflow JSON */}
			<div className="space-y-1">
				<div className="flex items-center justify-between">
					<span className="text-[8px] text-muted-foreground">
						API Workflow JSON (ComfyUI → Save (API Format))
					</span>
					<div className="flex gap-1">
						<input
							ref={fileInputRef}
							type="file"
							accept=".json,application/json"
							className="hidden"
							onChange={handleFileLoad}
						/>
						<Button
							type="button"
							variant="outline"
							size="sm"
							className="h-5 px-1.5 text-[8px]"
							onClick={() => fileInputRef.current?.click()}
						>
							Load JSON
						</Button>
						{hasWorkflow && (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="h-5 px-1.5 text-[8px]"
								onClick={() => handleWorkflowChange("")}
							>
								Clear
							</Button>
						)}
					</div>
				</div>
				<Textarea
					value={workflow}
					onChange={(e) => handleWorkflowChange(e.target.value)}
					placeholder='Paste ComfyUI API JSON here (optional tokens: {{PROMPT}}, {{SEED}}, {{WIDTH}}, {{HEIGHT}}, {{FRAMES}})'
					className="min-h-[64px] max-h-[120px] font-mono text-[8px] resize-y"
					rows={3}
				/>
			</div>
		</div>
	);
}
