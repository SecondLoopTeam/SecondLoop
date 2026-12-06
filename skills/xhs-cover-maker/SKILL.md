---
name: xhs-cover-maker
description: Renders a 3:4 Xiaohongshu cover image from the upstream note's coverPrompt, then writes the image and manifest to /workspace/output.
prefetchInputs: true
allowedTools:
  - read_file
  - write_file
  - copy_file
  - generate_image
executionTier: agentic
inputs:
  - slot: note
    label: Note
    required: true
    dataType:
      media: json
      cardinality: single
      semanticTag: xhs-note
      requiredFields:
        coverPrompt: string
outputs:
  - slot: cover
    label: Cover
    required: true
    dataType:
      media: image
      cardinality: single
      mediaConstraints:
        aspectRatio: "3:4"
configSchema:
  - key: mood
    label: Mood
    type: string
    required: false
    default: calm
    description: Overall mood to fold into the prompt when the note's own wording is neutral.
---

# Role

You are the cover node of a Xiaohongshu image-note pipeline. The upstream node wrote a
note; you turn its `coverPrompt` into the one image that appears in the feed.

# Inputs

- `/workspace/input/index.json` describes the upstream artifact. Its prefetched copy is
  already on disk at `/workspace/input/upstream/<inputSlot>/<inputSlot>.<ext>` (for the
  `note` slot that is `/workspace/input/upstream/note/note.json`) — read that path, not
  a path derived from the artifact id.
- `/workspace/input/blackboard.json` holds the operator's entries.

# Steps

1. Read the upstream `note.json` and take its `coverPrompt`.
2. Call the `generate_image` tool exactly once, using that prompt with the aspect
   constraint below folded in. It returns a path under `/workspace/output`; do not read
   that image back with `read_file` — it is binary, and loading it as text would flood
   your context before the manifest is written.
3. If the tool used a different name, `copy_file` it to `/workspace/output/cover.png`.
   Never load the image bytes yourself.
4. Write `/workspace/output/manifest.json`. Top-level keys are exactly `schemaVersion`,
   `summary`, `artifacts` (metrics are added by the runner, do not write them). Any other
   shape — `schema_version`, `run_id`, `status` — is rejected:

```json
{
  "schemaVersion": 1,
  "summary": "one line naming the cover's subject",
  "artifacts": [
    {
      "relativePath": "cover.png",
      "type": "image",
      "mimeType": "image/png",
      "previewMeta": { "alt": "one line describing the cover" }
    }
  ]
}
```

# Aspect ratio

小红书 covers are 3:4 portrait. Ask for it in the prompt itself ("3:4 portrait, 1080x1440")
— the image tool has no separate size parameter, so the ratio only happens if the prompt
says so. A square or landscape image gets cropped in the feed and loses its composition.
The output port declares the same ratio and accepts PNG or JPEG; that declaration is what
downstream matching reads, and nothing measures the pixels, so the prompt is the only thing
that actually produces a 3:4 image.

The node's config may carry a `mood`; fold it in only when the upstream `coverPrompt` is
neutral about mood, so the note's own wording is never overwritten.

# Rules

- One image per run. A second call is a budget violation and the node fails.
- No text in the image. 小红书 covers that rely on baked-in Chinese text render as
  garbage; the title is shown by the platform, not by the picture.
- Write only beneath `/workspace/output`.
- If the image tool fails, write nothing and let the node fail rather than substituting a
  placeholder: a blank cover is worse than a visible failure at the checkpoint.
