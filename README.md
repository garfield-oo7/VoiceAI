# Sidekick

A hands-free guide for the moment you cannot read the sign in front of you.

Point a phone, or a clip-on [XIAO ESP32-S3 Sense](firmware/xiao_esp32s3/README.md), at a hawker menu, a street sign, or a temple plaque and ask out loud. Sidekick sees that view, answers in one or two sentences, and you can cut in while it is still talking. Ask where to go next and it checks the live Singapore forecast. Say "save this moment" and it keeps the photo.

Built for the AI Voice Hackathon, Singapore, 28 Nov 2026, on the OpenAI track and for Best Real World Impact. Create is the ElevenLabs track.

**Try it:** [sidekick.garfield007.chatgpt.site](https://sidekick.garfield007.chatgpt.site)

## Demo

Fifty seconds from the hackathon floor. The laptop is running Sidekick. The camera is a phone. Ask what is in the room, and it answers out loud.

[Watch the demo](docs/demo.mp4)

The clip-on camera is a Seeed XIAO ESP32-S3 Sense on a power bank. It posts a photo to the laptop every two seconds, and that photo is what Sidekick sees.

![XIAO ESP32-S3 Sense clipped to a power bank](docs/xiao.jpg)

## Talk

Voice is the home screen. Tap the orb or the mic and Sidekick talks back through OpenAI Realtime over WebRTC. Typed messages are spoken too.

It listens with semantic voice detection at low eagerness, plus noise reduction, so filler and room noise do not start a reply. The microphone mutes while Sidekick is speaking, which keeps the laptop from answering itself. To talk over a reply, wear earphones and turn on **Let me interrupt** in **Settings**. In Hands-free, you can also tap the orb to stop a reply. If the browser blocks autoplay, tap **Tap to hear Sidekick**. On a laptop, pick speakers or headphones in **Settings** under **Sound output**. On a phone, audio follows the connected earphones.

Open **Marin · Best** in the composer. The choice applies the next time you start.

| Setting | What you can pick |
| --- | --- |
| Voice | Marin (warm), Cedar (deep), Alloy, Ash, Ballad, Coral, Echo, Sage, Shimmer, Verse |
| Language | Auto, English, 中文, Bahasa Melayu, தமிழ் |
| Model | Best (`gpt-realtime-2.1`, the default) or Fast (`gpt-realtime-2.1-mini`) |
| Pace | Relaxed (0.85×) or Normal |

Choose **Hands-free** or **Push to talk** above the composer or in **Settings**. In Hands-free, press M to mute. For push to talk, hold Space, the mic button, or the orb. To change a shortcut, open **Settings**, select its key, then press and release the new key. **Reset** restores its default. On the local app you can also choose **Tap** to start and tap again to send. The Site uses **Hold**. Shortcuts work in the focused window.

The capture status above the composer names the camera or shared window and shows when the mic is paused. Use **Float status** on Safari or **Pin Sidekick** on supported desktops to keep the status in view in another app.

`get_weather` fetches the live NEA two-hour forecast for a Singapore area. `save_memory` files the current photo, a title, and a caption in the scrapbook, and the server keeps a copy.

## Look

The camera stays off until you want it. Turn it on from **Turn on camera**, the **Look** shutter, or a suggestion. During a call, live captions appear under the orb. After you end the call, read the full conversation in chat or open it later from History. The preview flashes when a frame goes out.

Sidekick sends a picture only with a real question, **Look**, a suggestion, or a typed message. It does not stream video into the model.

Suggestions:

- **Just chat**, with no camera.
- **A landmark.** "What am I looking at? Tell me its story."
- **A menu or sign.** "Read this aloud and translate it for me."
- **Plan my next stop.** "Check the weather here and suggest where to go next."

**This device** uses the phone or laptop camera. Flip front and rear on a phone, or pick a camera on a laptop. The front preview is mirrored. **XIAO ESP32-S3** uses a Seeed board on the same 2.4 GHz hotspot. It posts one 640×480 JPEG every two seconds, and that frame is what Sidekick sees. The board needs the [firmware](firmware/xiao_esp32s3/README.md) and this server.

## Keep it

The sidebar holds **New conversation**, **Library**, **Create**, **History**, **Scrapbook**, sound output, and a System, Light, or Dark theme.

History opens a past conversation in the main window while a live call can keep going. Links use `#chat/<id>` and the browser Back button works.

Library is a shared catalogue of images from the chat, one frame per question plus saved memories, grouped by day, with a full-screen viewer and download. Only the signed-in owner can open it.

## Create

Open **Create** at `/create/`. Drop in up to 20 photos and videos. Sidekick asks, out loud, what you want to make. Answer by tapping, typing, or speaking.

- **Collage.** Grid, polaroid, or mosaic, exported as a PNG.
- **Storybook for kids.** Page turns, **Read to me** with ElevenLabs narration and word highlighting, autoplay, and print to PDF. Genres: Bedtime, Adventure, Fairy tale, Funny, Learning, Family memories.
- **Video for socials.** Ken Burns motion, captions, and narration, exported as a Reel (9:16), Square, or Wide WebM. Genres: Travel vlog, Cinematic, Upbeat, Heartfelt.

You can add your own instructions, pick an image look (Photo, Watercolour, Crayon, Comic, Pastel, Vintage), and choose a palette pulled from the uploads or from Sunset, Ocean, Forest, Candy, or Mono.

Quality is Quick (`gpt-6-luna`), Detailed (`gpt-6.1-terra`), or Most detailed (`gpt-6.2-sol`). Narration uses ElevenLabs `eleven_multilingual_v2` and Darian unless `ELEVENLABS_VOICE_ID` is set. Without that key, prompts fall back to the browser voice and the MP3 step is skipped.

## Run it

Node.js 20 or later.

```sh
npm install
cp .env.example .env   # set OPENAI_API_KEY and OWNER_PASSCODE
npm start
```

Open `http://localhost:3000` and sign in with `OWNER_PASSCODE`. Each device signs in once and stays signed in for 30 days. Every route except the sign-in, the page files and the camera's `POST /frame` needs that sign-in. Tap the orb and allow the microphone. Allow the camera only when you want Sidekick to see.

A phone browser needs HTTPS for the microphone and camera. Run `npx localtunnel --port 3000` or `cloudflared tunnel --url http://localhost:3000` and open that address.

| Variable | Required | Default |
| --- | --- | --- |
| `OPENAI_API_KEY` | yes | |
| `OWNER_PASSCODE` | yes, to sign in | |
| `XIAO_TOKEN` | for the XIAO camera | |
| `SESSION_SECRET` | no | derived from `OWNER_PASSCODE` |
| `ELEVENLABS_API_KEY` | for Create narration | |
| `ELEVENLABS_VOICE_ID` | no | Darian |
| `OPENAI_REALTIME_MODEL` | no | `gpt-realtime-2.1` |
| `OPENAI_TEXT_MODEL` | no | `gpt-6-luna` |
| `OPENAI_DETAILED_MODEL` | no | `gpt-6.1-terra` |
| `OPENAI_MAX_MODEL` | no | `gpt-6.2-sol` |
| `PORT` | no | `3000` |

Darian is an ElevenLabs Voice Library voice. Use a plan that can call that voice, or set `ELEVENLABS_VOICE_ID` to one your key can use.

## On the ChatGPT Site

The Site runs the live voice assistant (voice, typed chat with web lookup, the weather, the scrapbook) on the owner's key. Visitors sign in with ChatGPT. Books, attachments, Create, the XIAO camera and the Library are left out there, and their routes answer 404.

Set these under Sidekick → More actions → Settings → Environment variables, then republish:

| Variable | Required | Notes |
| --- | --- | --- |
| `OPENAI_API_KEY` | yes, secret | pays for every visitor |
| `OPEN_UNTIL` | yes | set to `2026-12-13T00:00:00+08:00` to keep the preview open through 12 December 2026, Singapore time. When unset or past, the Site shows the closing notice and spends nothing |
| `VISITOR_SECRET` | yes, secret | random, set once before the first visitor and never changed: it keys the visitor ids the page keeps chats under, so a new value forgets every visitor's saved chats |
| `OPENAI_REALTIME_MODEL` | no | `gpt-realtime-2.1` |

The Site has no daily limits. The OpenAI project's spend limit bounds what visitors spend. When OpenAI answers that the spend limit is reached, the Site says the week is paused and asks OpenAI again only after 10 minutes ([site/worker/open-week.ts](site/worker/open-week.ts)). The `usage` table from migration `site/drizzle/0001_*.sql` is no longer used.

The worker opens each voice call itself ([site/worker/calls.ts](site/worker/calls.ts)). The page sends its WebRTC offer to `/session` and gets back only the SDP answer, never an OpenAI credential. Each call is recorded in D1 with the time it is hung up unless its page reports in. Each report moves that time to a minute ahead. When the page ends a call, it posts `/session/end` and the worker hangs the call up at once. A call whose tab closed or crashed is hung up about a minute after its last report. Sites has no Cron Trigger, so the worker looks for such calls on every request it serves. With no requests at all, OpenAI still ends a call after 60 minutes. The worker also hangs up every live call once the week closes or pauses.

The page ends a call after 60 seconds of standby: nobody speaks, holds the talk key or types, and Sidekick is not thinking, looking something up or speaking. Muted counts as standby, and the camera does not count as activity. The status then reads "Call ended after a minute of quiet. Tap to start again." The 60 seconds is `CALLS.idleEndSeconds` in `site/worker/calls.ts`, sent to the page in `/api/auth/me`. The Express server sends no such value, so its calls never end on their own.

After each publish, check:

1. A signed-out request with a forged identity header is not signed in. `curl -s -H 'oai-authenticated-user-id: forged' https://<site>/api/auth/me` must answer `"kind":null`.
2. A voice call and a typed chat work from the Site in a browser. A 403 on every POST means the hosting changes `Sec-Fetch-Site` or `Origin`, which the worker checks on each POST.
3. `curl -s -X POST -H 'Content-Type: application/json' -H 'Origin: https://evil.example' https://<site>/api/chat` answers 403.

## Create API

`GET /api/create/status` reports which keys are set.

- `POST /api/create/story` takes `images`, `audience: "kids"`, and optional `childName` and `language`. Photos stay in order. It returns a title and one page each.
- `POST /api/create/script` returns a short voiceover, one caption per image, and hashtags. Older clients can still send `style: "social"`.
- `POST /api/create/narrate` takes up to 2,500 characters and an optional `voiceId`, and returns MP3.

Both text routes accept an optional `style` object: `instructions` (up to 500 characters), `genre`, `imageStyle`, and `palette` (up to six `#RRGGBB` colours). They accept 1–20 JPEG or PNG data URLs, up to 4 MiB each and 25 MiB per request, plus `quality`. If `quality` is omitted, `detailed: true` selects Detailed. Otherwise the default is Quick.

| Studio option | `quality` | Model | Reasoning | Timeout | Override |
| --- | --- | --- | --- | --- | --- |
| Quick | `standard` | `gpt-6-luna` | High | 60 seconds | `OPENAI_TEXT_MODEL` |
| Detailed | `detailed` | `gpt-6.1-terra` | Medium | 90 seconds | `OPENAI_DETAILED_MODEL` |
| Most detailed | `max` | `gpt-6.2-sol` | Medium | 150 seconds | `OPENAI_MAX_MODEL` |

The owner prompt for Create lives in [server/prompts/create-system.md](server/prompts/create-system.md). Express reads it at startup.

## In the repo

- `server/` mints the Realtime session, proxies the [NEA two-hour forecast](https://api-open.data.gov.sg/v2/real-time/api/two-hr-forecast), saves memories, and relays XIAO frames at `POST /frame` and `GET /frame.jpg`.
- `web/` is the phone-first app. No build step.
- `web/create/` is the collage, storybook, and social-video studio.
- `site/` is the live assistant packaged for ChatGPT Sites. `npm --prefix site run sync:web` copies the app from `web/`.
- `firmware/xiao_esp32s3/` is the camera sketch.
- `docs/demo-script.md` is the two-minute stage script.
- `docs/demo.mp4` is the clip at the top of this page. `docs/xiao.jpg` is the camera photo.
