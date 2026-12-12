"""ComfyUI video generation service (LTX-2.5, LTX-2.3, MiniMax H3, etc.).

Isolated custom module so upstream OpenCut-AI updates remain conflict-free.
Communicates with a local (Stability Matrix) or remote (Colab / tunnel)
ComfyUI server via its standard HTTP API:
  - GET  /system_stats
  - POST /prompt
  - GET  /history/{prompt_id}
  - GET  /view
"""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import os
import random
from typing import Any
from urllib.parse import urlparse, urlunparse

import httpx

from app.config import settings

logger = logging.getLogger(__name__)

DEFAULT_COMFYUI_URL = os.environ.get(
    "OPENCUTAI_COMFYUI_URL", "http://host.docker.internal:8188"
)

VIDEO_EXTENSIONS = (".mp4", ".webm", ".mkv", ".mov", ".gif")


def normalize_comfyui_url(raw_url: str | None) -> str:
    """Normalize user-supplied ComfyUI URL for access from inside Docker."""
    url = (raw_url or "").strip().rstrip("/")
    if not url:
        return DEFAULT_COMFYUI_URL

    if not url.startswith(("http://", "https://")):
        url = f"http://{url}"

    # Inside Docker containers, localhost/127.0.0.1 refers to the container itself.
    # Rewrite to host.docker.internal when running inside a container.
    in_docker = os.path.exists("/.dockerenv")
    if in_docker:
        parsed = urlparse(url)
        if parsed.hostname in ("localhost", "127.0.0.1"):
            port_part = f":{parsed.port}" if parsed.port else ""
            netloc = f"host.docker.internal{port_part}"
            url = urlunparse(parsed._replace(netloc=netloc)).rstrip("/")

    return url


async def test_comfyui_connection(raw_url: str | None) -> dict[str, Any]:
    """Check connectivity to a ComfyUI server and return basic system info."""
    base_url = normalize_comfyui_url(raw_url)
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get(f"{base_url}/system_stats")
            resp.raise_for_status()
            data = resp.json()
            devices = data.get("devices", [])
            gpu_names = [d.get("name", "Unknown") for d in devices if isinstance(d, dict)]
            return {
                "connected": True,
                "url": base_url,
                "devices": gpu_names,
                "comfyuiVersion": data.get("system", {}).get("comfyui_version", ""),
            }
    except Exception as exc:
        return {
            "connected": False,
            "url": base_url,
            "error": str(exc) or f"{type(exc).__name__} (check ComfyUI --listen 0.0.0.0 and firewall port 8188)",
        }


def _replace_placeholders(obj: Any, replacements: dict[str, Any]) -> Any:
    """Recursively replace {{PLACEHOLDER}} tokens inside a workflow JSON."""
    if isinstance(obj, str):
        for token, val in replacements.items():
            if obj == token:
                return val
            if token in obj:
                obj = obj.replace(token, str(val))
        return obj
    if isinstance(obj, list):
        return [_replace_placeholders(item, replacements) for item in obj]
    if isinstance(obj, dict):
        return {k: _replace_placeholders(v, replacements) for k, v in obj.items()}
    return obj


def _follow_text_target(
    wf: dict[str, Any], node_id: str, prompt_text: str, visited: set[str] | None = None
) -> bool:
    """Follow upstream links from a positive conditioning node to inject prompt_text
    into either a direct string field or a linked PrimitiveString/Multiline node.
    """
    if visited is None:
        visited = set()
    if node_id in visited or node_id not in wf:
        return False
    visited.add(node_id)

    node = wf[node_id]
    if not isinstance(node, dict):
        return False
    inputs = node.get("inputs")
    if not isinstance(inputs, dict):
        return False

    # 1. If this node has a text/prompt/value/string input, check link first then raw str
    for key in ("text", "prompt", "value", "string", "positive"):
        if key not in inputs:
            continue
        val = inputs[key]
        if isinstance(val, list) and len(val) >= 1 and isinstance(val[0], str):
            if _follow_text_target(wf, val[0], prompt_text, visited):
                return True
        elif isinstance(val, str):
            # Avoid overwriting non-prompt strings on loader/config nodes
            class_type = str(node.get("class_type", ""))
            if any(
                k in class_type
                for k in ("CLIPTextEncode", "TextEncode", "PrimitiveString", "String", "Prompt")
            ):
                inputs[key] = prompt_text
                return True

    # 2. Traverse conditioning passthrough nodes (e.g. LTXVConditioning, LTXVCropGuides)
    for link_key in ("positive", "conditioning"):
        val = inputs.get(link_key)
        if isinstance(val, list) and len(val) >= 1 and isinstance(val[0], str):
            if _follow_text_target(wf, val[0], prompt_text, visited):
                return True

    return False


def _collect_negative_node_ids(wf: dict[str, Any]) -> set[str]:
    """Collect node IDs reachable from 'negative' conditioning inputs so we never overwrite them."""
    neg_ids: set[str] = set()
    stack: list[str] = []
    for node in wf.values():
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs")
        if not isinstance(inputs, dict):
            continue
        neg = inputs.get("negative")
        if isinstance(neg, list) and len(neg) >= 1 and isinstance(neg[0], str):
            stack.append(neg[0])

    while stack:
        nid = stack.pop()
        if nid in neg_ids or nid not in wf:
            continue
        neg_ids.add(nid)
        n = wf[nid]
        if not isinstance(n, dict) or not isinstance(n.get("inputs"), dict):
            continue
        for k in ("negative", "text", "prompt", "value", "string"):
            v = n["inputs"].get(k)
            if isinstance(v, list) and len(v) >= 1 and isinstance(v[0], str):
                stack.append(v[0])
    return neg_ids


def _auto_inject_parameters(
    workflow: dict[str, Any],
    prompt_text: str,
    width: int,
    height: int,
    duration: int,
    seed: int,
    had_prompt_placeholder: bool,
) -> dict[str, Any]:
    """Graph-aware injection of positive prompt and seed into ComfyUI API workflows
    (supports LTX-2.3/2.5 subgraphs, PrimitiveStringMultiline, MiniMax H3, etc.).
    """
    wf = copy.deepcopy(workflow)

    # Randomize seed on sampler / noise nodes for fresh generations
    for _node_id, node in wf.items():
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs")
        if not isinstance(inputs, dict):
            continue
        for seed_key in ("seed", "noise_seed"):
            if seed_key in inputs and isinstance(inputs[seed_key], int):
                inputs[seed_key] = seed

    if had_prompt_placeholder:
        return wf

    # Priority 1: Follow `inputs["positive"]` graph links from samplers/guiders/conditioning
    positive_injected = False
    for _node_id, node in wf.items():
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs")
        if not isinstance(inputs, dict):
            continue
        pos = inputs.get("positive")
        if isinstance(pos, list) and len(pos) >= 1 and isinstance(pos[0], str):
            if _follow_text_target(wf, pos[0], prompt_text):
                positive_injected = True
                break

    if positive_injected:
        return wf

    # Priority 2: Fallback scan, explicitly excluding any negative-branch nodes
    neg_ids = _collect_negative_node_ids(wf)
    for node_id, node in wf.items():
        if node_id in neg_ids or not isinstance(node, dict):
            continue
        class_type = str(node.get("class_type", ""))
        inputs = node.get("inputs")
        if not isinstance(inputs, dict):
            continue
        meta_title = str(node.get("_meta", {}).get("title", "")).lower()
        if "negative" in meta_title:
            continue
        if any(
            k in class_type
            for k in ("CLIPTextEncode", "TextEncode", "PrimitiveString", "Prompt")
        ):
            for text_key in ("text", "value", "prompt", "string"):
                if text_key in inputs and isinstance(inputs[text_key], str):
                    inputs[text_key] = prompt_text
                    return wf

    return wf


def _extract_video_output(history_entry: dict[str, Any]) -> dict[str, str] | None:
    """Find the first generated video/gif file in a ComfyUI history outputs block."""
    outputs = history_entry.get("outputs", {})
    if not isinstance(outputs, dict):
        return None

    for _node_id, node_out in outputs.items():
        if not isinstance(node_out, dict):
            continue
        # Check common ComfyUI video output keys (VHS_VideoCombine, SaveVideo, etc.)
        for key in ("videos", "gifs", "images"):
            items = node_out.get(key)
            if not isinstance(items, list):
                continue
            for item in items:
                if not isinstance(item, dict):
                    continue
                filename = str(item.get("filename", ""))
                if filename.lower().endswith(VIDEO_EXTENSIONS):
                    return {
                        "filename": filename,
                        "subfolder": str(item.get("subfolder", "")),
                        "type": str(item.get("type", "output")),
                    }
    return None


async def run_comfyui_generation(
    job_id: str,
    jobs_store: dict[str, dict[str, Any]],
    prompt: str,
    duration: int,
    width: int,
    height: int,
    model_id: str,
    comfyui_url: str = "",
    comfyui_workflow: str = "",
) -> None:
    """Submit a workflow to ComfyUI, poll until completion, and save the video."""
    base_url = normalize_comfyui_url(comfyui_url)

    if not comfyui_workflow.strip():
        jobs_store[job_id]["status"] = "failed"
        jobs_store[job_id]["error"] = (
            f"ComfyUI API Workflow JSON is not configured for {model_id or 'this model'}. "
            "Export your workflow via ComfyUI 'Save (API Format)' and paste/load it in the ComfyUI Settings box."
        )
        return

    try:
        raw_workflow = json.loads(comfyui_workflow)
        if not isinstance(raw_workflow, dict):
            raise ValueError("Workflow JSON must be an object mapping node IDs to node definitions.")
        # Unwrap if user pasted {"prompt": {...}}
        if "prompt" in raw_workflow and isinstance(raw_workflow["prompt"], dict):
            raw_workflow = raw_workflow["prompt"]
    except Exception as exc:
        jobs_store[job_id]["status"] = "failed"
        jobs_store[job_id]["error"] = f"Invalid ComfyUI Workflow JSON: {exc}"
        return

    seed = random.randint(1, 2**31 - 1)
    had_prompt_placeholder = "{{PROMPT}}" in comfyui_workflow
    replacements = {
        "{{PROMPT}}": prompt,
        "{{WIDTH}}": width,
        "{{HEIGHT}}": height,
        "{{DURATION}}": duration,
        "{{FRAMES}}": max(17, duration * 24 + 1),
        "{{SEED}}": seed,
    }
    prepared = _replace_placeholders(raw_workflow, replacements)
    prepared = _auto_inject_parameters(
        prepared,
        prompt_text=prompt,
        width=width,
        height=height,
        duration=duration,
        seed=seed,
        had_prompt_placeholder=had_prompt_placeholder,
    )

    try:
        async with httpx.AsyncClient(timeout=30) as client:
            submit_resp = await client.post(
                f"{base_url}/prompt",
                json={"prompt": prepared, "client_id": f"opencut-{job_id}"},
            )
            if submit_resp.status_code != 200:
                jobs_store[job_id]["status"] = "failed"
                jobs_store[job_id]["error"] = (
                    f"ComfyUI /prompt error ({submit_resp.status_code}): {submit_resp.text[:300]}"
                )
                return

            prompt_id = submit_resp.json().get("prompt_id")
            if not prompt_id:
                jobs_store[job_id]["status"] = "failed"
                jobs_store[job_id]["error"] = "ComfyUI did not return a prompt_id."
                return

            logger.info("ComfyUI job %s queued as prompt_id=%s (%s)", job_id, prompt_id, model_id)

            # Poll up to 15 minutes (video models like LTX-2.5 / MiniMax H3 can take several minutes)
            for _ in range(300):
                await asyncio.sleep(3)
                hist_resp = await client.get(f"{base_url}/history/{prompt_id}")
                if hist_resp.status_code != 200:
                    continue
                hist_data = hist_resp.json()
                entry = hist_data.get(prompt_id)
                if not isinstance(entry, dict):
                    continue

                status_info = entry.get("status", {})
                if status_info.get("status_str") == "error":
                    jobs_store[job_id]["status"] = "failed"
                    jobs_store[job_id]["error"] = (
                        f"ComfyUI execution failed: {str(status_info.get('messages', ''))[:300]}"
                    )
                    return

                video_info = _extract_video_output(entry)
                if video_info:
                    view_resp = await client.get(
                        f"{base_url}/view",
                        params=video_info,
                        timeout=120,
                    )
                    view_resp.raise_for_status()

                    ext = os.path.splitext(video_info["filename"])[1] or ".mp4"
                    out_name = f"video_{job_id}{ext}"
                    out_path = os.path.join(settings.GENERATED_DIR, out_name)
                    os.makedirs(settings.GENERATED_DIR, exist_ok=True)
                    with open(out_path, "wb") as f:
                        f.write(view_resp.content)

                    jobs_store[job_id]["status"] = "completed"
                    jobs_store[job_id]["videoUrl"] = f"/generated/{out_name}"
                    return

                if status_info.get("completed"):
                    jobs_store[job_id]["status"] = "failed"
                    jobs_store[job_id]["error"] = (
                        "ComfyUI finished the workflow, but no video file (.mp4/.webm/.gif) "
                        "was found in the output nodes (ensure SaveVideo or VHS_VideoCombine is connected)."
                    )
                    return

            jobs_store[job_id]["status"] = "failed"
            jobs_store[job_id]["error"] = "ComfyUI generation timed out (15 min)."

    except httpx.ConnectError:
        jobs_store[job_id]["status"] = "failed"
        jobs_store[job_id]["error"] = (
            f"Cannot connect to ComfyUI at {base_url}. "
            "Make sure ComfyUI (Stability Matrix) is running and reachable."
        )
    except Exception as exc:
        logger.exception("ComfyUI generation failed for job %s", job_id)
        jobs_store[job_id]["status"] = "failed"
        jobs_store[job_id]["error"] = str(exc)
