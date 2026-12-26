"""Multi-signal clip detection and scoring.

Orchestrates transcription, energy analysis, topic detection,
and LLM scoring to find the best clip-worthy moments in long-form content.
"""

import asyncio
import json
import logging
import os
from typing import Any

import httpx

from app.config import settings
from app.models.engagement import ScoredClip, ScoreClipRequest
from app.services.engagement.scorer import engagement_scorer
from app.services.model_backend import llm_backend
from app.services.stream_utils import streamed_llm_response

logger = logging.getLogger(__name__)


class ClipDetectionConfig:
    def __init__(
        self,
        min_duration: float = 15.0,
        max_duration: float = 90.0,
        max_clips: int = 10,
        language: str | None = None,
    ):
        self.min_duration = min_duration
        self.max_duration = max_duration
        self.max_clips = max_clips
        self.language = language


class ClipDetector:
    """Detects the best clip-worthy moments in long-form audio/video."""

    async def detect_clips(
        self,
        audio_path: str,
        config: ClipDetectionConfig,
        on_progress: Any = None,
        youtube_captions: list[dict] | None = None,
        slide_changes: list[float] | None = None,
    ) -> dict:
        """Full clip detection pipeline.

        If youtube_captions are provided (downloaded from YouTube's existing
        subtitles), uses those directly — skipping Whisper transcription entirely.
        Falls back to Whisper only when no YouTube captions are available.
        When slide_changes are provided, visual slide/scene transitions are used
        as primary clip boundaries so slide explanations are not split mid-slide
        or merged across multiple slides.

        Returns dict with 'clips', 'transcript_segments', 'total_duration', 'language'.
        """
        # Step 1: Use YouTube captions if available, otherwise transcribe
        if youtube_captions:
            if on_progress:
                await on_progress("analyzing", 0.20, f"Using YouTube captions ({len(youtube_captions)} segments)...")
            segments = youtube_captions
            language = config.language or "en"
        else:
            if on_progress:
                await on_progress("transcribing", 0.15, "No YouTube captions found, transcribing with Whisper...")
            segments, language = await self._transcribe(audio_path, config.language)

        if not segments:
            return {"clips": [], "transcript_segments": [], "total_duration": 0, "language": "unknown"}

        total_duration = max(s.get("end", 0) for s in segments) if segments else 0
        normalized_slides = sorted(
            t for t in (slide_changes or []) if 0 < t < total_duration
        )

        # Step 2: Find clip candidates via LLM
        if on_progress:
            await on_progress("analyzing", 0.50, "Finding clip-worthy moments...")

        raw_clips = await self._find_clips_llm(
            segments, config, total_duration, slide_changes=normalized_slides,
        )

        # Step 3: Clean up and deduplicate
        if on_progress:
            await on_progress("analyzing", 0.65, "Cleaning clip boundaries...")

        cleaned = self._cleanup_clips(
            raw_clips, segments, config, total_duration, slide_changes=normalized_slides,
        )

        # Step 4: Score engagement for each clip
        if on_progress:
            await on_progress("scoring", 0.75, f"Scoring {len(cleaned)} clips for engagement...")

        scored_clips = await self._score_clips(cleaned, segments, audio_path)

        # Order selected clips chronologically so reel_1..N match the video's
        # natural slide/chapter sequence when placed on the timeline.
        scored_clips.sort(key=lambda c: c.start)
        for idx, clip in enumerate(scored_clips):
            clip.index = idx

        if on_progress:
            await on_progress("completed", 1.0, f"Found {len(scored_clips)} clips")

        def _serialize_clip(c: ScoredClip) -> dict:
            data = c.model_dump()
            # Add computed properties that model_dump() misses
            data["duration"] = c.duration
            data["engagement"] = c.engagement.to_response()
            return data

        return {
            "clips": [_serialize_clip(c) for c in scored_clips],
            "transcript_segments": segments,
            "total_duration": round(total_duration, 2),
            "language": language or "unknown",
        }

    async def _transcribe(self, audio_path: str, language: str | None) -> tuple[list[dict], str | None]:
        """Transcribe audio via the Whisper service, chunking if needed."""
        # Get audio duration
        duration = await self._get_duration(audio_path)

        # For shorter audio (<30 min), send directly to Whisper
        # For longer audio, chunk into 30-min segments
        chunk_duration = 1800  # 30 minutes
        if duration <= chunk_duration * 1.1:
            return await self._transcribe_chunk(audio_path, language)

        # Chunk the audio
        all_segments = []
        detected_lang = language
        num_chunks = int(duration / chunk_duration) + 1

        for i in range(num_chunks):
            start = i * chunk_duration
            end = min((i + 1) * chunk_duration + 5, duration)  # 5s overlap
            if start >= duration:
                break

            chunk_path = audio_path.rsplit(".", 1)[0] + f"_chunk{i}.wav"
            try:
                await self._extract_audio_segment(audio_path, chunk_path, start, end)
                chunk_segments, lang = await self._transcribe_chunk(chunk_path, language)
                if not detected_lang and lang:
                    detected_lang = lang

                # Offset timestamps
                for seg in chunk_segments:
                    seg["start"] = round(seg.get("start", 0) + start, 3)
                    seg["end"] = round(seg.get("end", 0) + start, 3)
                    for w in seg.get("words", []):
                        w["start"] = round(w.get("start", 0) + start, 3)
                        w["end"] = round(w.get("end", 0) + start, 3)

                all_segments.extend(chunk_segments)
            finally:
                if os.path.exists(chunk_path):
                    os.remove(chunk_path)

        # Deduplicate overlapping segments at chunk boundaries
        all_segments = self._deduplicate_segments(all_segments)

        return all_segments, detected_lang

    async def _transcribe_chunk(self, audio_path: str, language: str | None) -> tuple[list[dict], str | None]:
        """Send a single audio file to the Whisper service for transcription."""
        try:
            async with httpx.AsyncClient(timeout=600) as client:
                with open(audio_path, "rb") as f:
                    files = {"file": (os.path.basename(audio_path), f, "audio/wav")}
                    data: dict[str, str] = {}
                    if language:
                        data["language"] = language

                    resp = await client.post(
                        f"{settings.WHISPER_SERVICE_URL}/transcribe",
                        files=files,
                        data=data,
                    )

                    if resp.status_code != 200:
                        logger.error("Whisper transcription failed: %s", resp.text[:300])
                        return [], None

                    result = resp.json()
                    segments = result.get("segments", [])
                    lang = result.get("language")
                    return segments, lang

        except httpx.ConnectError:
            logger.error("Whisper service not available at %s", settings.WHISPER_SERVICE_URL)
            raise RuntimeError(
                "Whisper transcription service is not available. "
                "Start it with: docker compose up -d whisper-service"
            )

    async def _find_clips_llm(
        self,
        segments: list[dict],
        config: ClipDetectionConfig,
        total_duration: float,
        slide_changes: list[float] | None = None,
    ) -> list[dict]:
        """Use LLM to find clip-worthy moments in the transcript."""
        available = await llm_backend.check_available()
        if not available:
            # Fallback: split using detected slide transitions or natural pauses
            logger.warning("LLM not available, using slide/pause-aware fallback for clip detection")
            return self._fallback_even_split(
                segments, config, total_duration, slide_changes=slide_changes,
            )

        # Build transcript text with timestamps and visual slide-change markers
        transcript_lines = []
        slide_idx = 0
        slides = slide_changes or []
        for seg in segments:
            seg_start = seg.get("start", 0)
            while slide_idx < len(slides) and slides[slide_idx] <= seg_start + 0.5:
                transcript_lines.append(f"--- [SLIDE CHANGE at {slides[slide_idx]:.1f}s] ---")
                slide_idx += 1
            transcript_lines.append(f"[{seg_start:.1f}s-{seg.get('end', 0):.1f}s] {seg.get('text', '')}")

        # Chunk transcript to fit context window (~4k tokens), splitting on newlines
        full_text = "\n".join(transcript_lines)
        max_chars = 12000  # ~3k tokens
        chunks = self._split_on_newlines(full_text, max_chars)

        slide_guidance = (
            "\nCRITICAL BOUNDARY RULES (SLIDE/TOPIC COMPLETENESS):\n"
            "- Notice the `--- [SLIDE CHANGE at XX.Xs] ---` markers indicating visual slide transitions.\n"
            "- Each clip MUST cover ONE single slide/topic cleanly from its beginning to its end.\n"
            "- NEVER cut in the middle of a sentence or in the middle of explaining a slide.\n"
            "- NEVER merge two unrelated slides into one clip unless a slide is very short (<10s) and directly continues the same point.\n"
            "- Start each clip at the beginning of the sentence right after a slide change, and end right at the final sentence before the next slide change.\n"
            if slides
            else "\nCRITICAL BOUNDARY RULES (TOPIC COMPLETENESS):\n"
            "- Each clip MUST cover ONE complete topic/section cleanly from its opening sentence to its closing sentence.\n"
            "- NEVER cut in the middle of a sentence or explanation, and NEVER bleed into the next topic.\n"
        )

        all_clips = []
        for chunk_idx, chunk in enumerate(chunks):
            prompt = f"""You are a precise video editor. Analyze this transcript and extract clean, self-contained short-form clips (TikTok, YouTube Shorts, Reels).

Target duration per clip: {config.min_duration:.0f}-{config.max_duration:.0f} seconds (prefer completeness of the slide/topic over rigid duration).
{slide_guidance}
Score each clip 0-100 based on:
- Topic/slide completeness (starts cleanly, finishes the explanation without cutting off)
- Standalone value (makes sense without context)
- Hook strength (grabs attention in first 2 seconds)
- Emotional/informational impact

Transcript (part {chunk_idx + 1}/{len(chunks)}):
{chunk}

Respond with JSON: {{"clips": [{{"title": "catchy title", "start": float, "end": float, "score": int, "reason": "why engaging", "tags": ["tag1"]}}]}}

Return up to {config.max_clips} clips. Only clips scoring 40+. Sort by score descending."""

            try:
                data = await llm_backend.generate_json(prompt=prompt)
                clips = data.get("clips", [])
                all_clips.extend(clips)
            except Exception as e:
                logger.warning("LLM clip finding failed for chunk %d: %s", chunk_idx, e)

        if not all_clips:
            logger.warning("LLM returned no clips, falling back to slide/pause-aware segmentation")
            return self._fallback_even_split(
                segments, config, total_duration, slide_changes=slide_changes,
            )

        return all_clips

    def _fallback_even_split(
        self,
        segments: list[dict],
        config: ClipDetectionConfig,
        total_duration: float,
        slide_changes: list[float] | None = None,
    ) -> list[dict]:
        """Fallback when LLM is unavailable: split at slide transitions or natural sentence pauses."""
        slides = slide_changes or []
        if slides:
            boundaries = [0.0, *slides, total_duration]
            raw_ranges: list[tuple[float, float]] = []
            for i in range(len(boundaries) - 1):
                s, e = boundaries[i], boundaries[i + 1]
                if e - s < 2.0:
                    continue
                # Merge tiny transition slides (< min_duration * 0.6) into the previous range
                if raw_ranges and (e - s) < config.min_duration * 0.6 and (e - raw_ranges[-1][0]) <= config.max_duration * 1.2:
                    raw_ranges[-1] = (raw_ranges[-1][0], e)
                else:
                    raw_ranges.append((s, e))

            clips = []
            for s, e in raw_ranges:
                if e - s < config.min_duration * 0.5:
                    continue
                title_seg = next(
                    (seg for seg in segments if seg.get("end", 0) > s and seg.get("start", 0) < e),
                    None,
                )
                clips.append({
                    "title": (title_seg.get("text", "Slide") if title_seg else "Slide")[:50],
                    "start": s,
                    "end": e,
                    "score": 60,
                    "reason": "Detected slide section",
                    "tags": ["slide"],
                })
                if len(clips) >= config.max_clips:
                    break
            if clips:
                return clips

        clips = []
        target_duration = (config.min_duration + config.max_duration) / 2
        current_start = segments[0].get("start", 0.0) if segments else 0.0

        for idx, seg in enumerate(segments):
            seg_end = seg.get("end", 0)
            elapsed = seg_end - current_start
            if elapsed < target_duration:
                continue

            next_gap = (
                segments[idx + 1].get("start", seg_end) - seg_end
                if idx + 1 < len(segments)
                else 1.0
            )
            is_boundary = self._is_sentence_end(seg.get("text", "")) or next_gap >= 0.4
            if not is_boundary and elapsed < config.max_duration:
                continue

            clips.append({
                "title": seg.get("text", "Clip")[:50],
                "start": current_start,
                "end": seg_end,
                "score": 50,
                "reason": "Auto-detected segment",
                "tags": [],
            })
            current_start = segments[idx + 1].get("start", seg_end) if idx + 1 < len(segments) else seg_end

            if len(clips) >= config.max_clips:
                break

        return clips

    @staticmethod
    def _is_sentence_end(text: str) -> bool:
        """Return True if text ends with Japanese or English sentence punctuation."""
        stripped = (text or "").strip()
        return stripped.endswith(("。", "！", "？", ".", "!", "?", "」", "』"))

    def _cleanup_clips(
        self,
        raw_clips: list[dict],
        segments: list[dict],
        config: ClipDetectionConfig,
        total_duration: float,
        slide_changes: list[float] | None = None,
    ) -> list[dict]:
        """Validate, deduplicate, and snap clip boundaries to slide & sentence edges."""
        slides = slide_changes or []
        validated = []
        for clip in raw_clips:
            start = max(0.0, float(clip.get("start", 0)))
            end = min(total_duration, float(clip.get("end", start + 30)))

            # Snap start/end to nearby slide transitions and avoid spanning multiple slides
            if slides:
                start, end = self._align_to_slide_boundaries(
                    start, end, slides, config, total_duration,
                )

            # Enforce duration limits without hard mid-sentence truncation
            duration = end - start
            if duration < config.min_duration * 0.5:
                continue
            if duration > config.max_duration * 1.2:
                end = start + config.max_duration

            # Snap to natural sentence / pause boundaries
            start, end = self._snap_to_sentence(
                start, end, segments, max_end_limit=min(total_duration, start + config.max_duration * 1.25),
            )

            if end - start < config.min_duration * 0.5:
                continue

            validated.append({
                "title": str(clip.get("title", "Untitled")),
                "start": round(start, 2),
                "end": round(end, 2),
                "score": max(0, min(100, int(clip.get("score", 50)))),
                "reason": str(clip.get("reason", "")),
                "tags": [str(t) for t in clip.get("tags", [])],
            })

        # Remove overlapping clips (keep higher scored)
        validated.sort(key=lambda c: c["score"], reverse=True)
        non_overlapping = []
        for clip in validated:
            clip_duration = clip["end"] - clip["start"]
            if clip_duration <= 0:
                continue

            overlaps = False
            for existing in non_overlapping:
                overlap_start = max(clip["start"], existing["start"])
                overlap_end = min(clip["end"], existing["end"])
                if overlap_end > overlap_start:
                    overlap_ratio = (overlap_end - overlap_start) / clip_duration
                    if overlap_ratio > 0.3:
                        overlaps = True
                        break
            if not overlaps:
                non_overlapping.append(clip)

            if len(non_overlapping) >= config.max_clips:
                break

        return non_overlapping

    def _align_to_slide_boundaries(
        self,
        start: float,
        end: float,
        slides: list[float],
        config: ClipDetectionConfig,
        total_duration: float,
    ) -> tuple[float, float]:
        """Align a clip to visual slide transitions so it doesn't span or split slides."""
        # 1. Snap start to a nearby slide transition (within ±4s)
        nearest_start = min(slides, key=lambda s: abs(s - start), default=None)
        if nearest_start is not None and abs(nearest_start - start) <= 4.0:
            start = nearest_start

        # 2. If the clip spans across an internal slide transition and the first
        # slide alone is already long enough, trim to that slide boundary so one
        # clip doesn't bleed into the next slide.
        internal_slides = [s for s in slides if start + 4.0 < s < end - 4.0]
        if internal_slides:
            first_internal = internal_slides[0]
            if (first_internal - start) >= config.min_duration * 0.7:
                end = first_internal

        # 3. Snap end to a nearby slide transition (within ±6s, preferring slight
        # extension up to +6s so the slide finishes cleanly).
        nearest_end = min(slides, key=lambda s: abs(s - end), default=None)
        if nearest_end is not None and abs(nearest_end - end) <= 6.0 and nearest_end > start + config.min_duration * 0.5:
            end = min(total_duration, nearest_end)

        return start, end

    def _snap_to_sentence(
        self,
        start: float,
        end: float,
        segments: list[dict],
        max_end_limit: float | None = None,
    ) -> tuple[float, float]:
        """Adjust start/end to nearest natural sentence or pause boundary."""
        if not segments:
            return start, end

        # Find nearest segment start for clip start (prefer after a sentence end or pause)
        best_start = start
        best_start_score = float("inf")
        for idx, seg in enumerate(segments):
            seg_start = seg.get("start", 0.0)
            dist = abs(seg_start - start)
            if dist > 4.0:
                continue
            prev_is_boundary = (
                idx == 0
                or self._is_sentence_end(segments[idx - 1].get("text", ""))
                or (seg_start - segments[idx - 1].get("end", 0.0)) >= 0.4
            )
            penalty = 0.0 if prev_is_boundary else 1.5
            score = dist + penalty
            if score < best_start_score:
                best_start_score = score
                best_start = seg_start

        # Find nearest natural sentence/pause end for clip end.
        # Allow extending up to +8s to finish the current sentence instead of cutting mid-speech.
        best_end = end
        best_end_score = float("inf")
        limit = max_end_limit if max_end_limit is not None else end + 8.0
        for idx, seg in enumerate(segments):
            seg_end = seg.get("end", 0.0)
            if seg_end <= best_start + 1.0 or seg_end > limit:
                continue
            delta = seg_end - end
            if delta < -4.0 or delta > 8.0:
                continue
            next_gap = (
                segments[idx + 1].get("start", seg_end) - seg_end
                if idx + 1 < len(segments)
                else 1.0
            )
            is_boundary = self._is_sentence_end(seg.get("text", "")) or next_gap >= 0.4
            penalty = 0.0 if is_boundary else 4.0
            # Slightly prefer finishing the sentence (delta >= 0) over cutting early
            dir_penalty = 0.3 if delta < 0 else 0.0
            score = abs(delta) + penalty + dir_penalty
            if score < best_end_score:
                best_end_score = score
                best_end = seg_end

        return best_start, best_end

    async def _score_clips(
        self, clips: list[dict], segments: list[dict], audio_path: str
    ) -> list[ScoredClip]:
        """Run engagement scoring on each clip candidate."""
        scored = []
        for i, clip in enumerate(clips):
            # Gather transcript for this clip's time range
            clip_text = " ".join(
                seg.get("text", "")
                for seg in segments
                if seg.get("start", 0) >= clip["start"] and seg.get("end", 0) <= clip["end"]
            )
            clip_segments = [
                seg for seg in segments
                if seg.get("start", 0) >= clip["start"] and seg.get("end", 0) <= clip["end"]
            ]

            req = ScoreClipRequest(
                audio_path=audio_path,
                transcript_text=clip_text,
                transcript_segments=clip_segments,
                start=clip["start"],
                end=clip["end"],
                title=clip.get("title", ""),
            )

            try:
                engagement = await engagement_scorer.score_clip(req)
            except Exception as e:
                logger.warning("Engagement scoring failed for clip %d: %s", i, e)
                from app.models.engagement import EngagementScore
                engagement = EngagementScore()

            scored.append(ScoredClip(
                index=i,
                title=clip.get("title", f"Clip {i + 1}"),
                start=clip["start"],
                end=clip["end"],
                transcript_preview=clip_text[:200],
                tags=clip.get("tags", []),
                engagement=engagement,
            ))

        return scored

    def _deduplicate_segments(self, segments: list[dict]) -> list[dict]:
        """Remove duplicate segments at chunk boundaries."""
        if not segments:
            return segments

        segments.sort(key=lambda s: s.get("start", 0))
        deduped = [segments[0]]

        for seg in segments[1:]:
            prev = deduped[-1]
            # If this segment overlaps significantly with the previous one, skip it
            if seg.get("start", 0) < prev.get("end", 0) - 0.5:
                # Keep the longer one
                if seg.get("end", 0) > prev.get("end", 0):
                    deduped[-1] = seg
            else:
                deduped.append(seg)

        return deduped

    def _split_on_newlines(self, text: str, max_chars: int) -> list[str]:
        """Split text at newline boundaries near the max_chars limit."""
        if len(text) <= max_chars:
            return [text]

        chunks = []
        start = 0
        while start < len(text):
            end = start + max_chars
            if end >= len(text):
                chunks.append(text[start:])
                break
            # Find the last newline before the limit
            split_at = text.rfind("\n", start, end)
            if split_at <= start:
                split_at = end  # no newline found, hard split
            chunks.append(text[start:split_at])
            start = split_at + 1

        return chunks

    async def _get_duration(self, audio_path: str) -> float:
        """Get audio duration using ffprobe."""
        proc = await asyncio.create_subprocess_exec(
            "ffprobe", "-v", "quiet",
            "-show_entries", "format=duration",
            "-of", "json", audio_path,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, _ = await proc.communicate()
        try:
            return float(json.loads(stdout.decode())["format"]["duration"])
        except Exception:
            return 0

    async def _extract_audio_segment(self, src: str, dst: str, start: float, end: float) -> None:
        """Extract a time range from an audio file using FFmpeg."""
        cmd = [
            "ffmpeg", "-i", src,
            "-ss", str(start), "-t", str(end - start),
            "-acodec", "pcm_s16le", "-ar", "16000", "-ac", "1",
            "-y", dst,
        ]
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        await proc.communicate()


# Module-level singleton
clip_detector = ClipDetector()
