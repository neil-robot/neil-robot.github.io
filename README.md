# neil-robot.github.io

The website of Neil Robot: the landing page at https://neil-robot.github.io, and the backend of its educators' waitlist. The docs will join it under `/docs/`.

## Preview

```bash
python3 -m http.server -d site 8000      # then open http://localhost:8000
```

A media file that isn't there yet shows as a placeholder naming the file it needs. A fact still to confirm is underlined, with a small TBC tag. The waitlist form runs in preview mode, and sends nothing, until `site/assets/js/config.js` has its endpoint.

## What's here

| Path | What |
|---|---|
| `site/` | Everything that is served: `index.html`, `privacy.html`, `unsubscribe.html` (the waitlist emails link to it), `404.html`, `assets/` (CSS, JS, fonts, icon) and `media/` (videos and images) |
| `site/assets/js/config.js` | The settings to fill in before the launch: the waitlist endpoint, the contact address, analytics |
| `waitlist/` | The waitlist backend, a Google Apps Script on a Google Sheet: [setup and use](waitlist/README.md), and the [emails](waitlist/emails.md) |
| `scripts/check_site.py` | Checks the site. The deploy runs it, and publishes only when `--strict` passes |
| `scripts/encode_media.sh` | Turns raw footage into the files the page expects |
| `scripts/ldraw_to_glb.py`, `scripts/glb_to_shell.py` | Turn the Studio model into the 3D model on the page |
| `.github/workflows/pages.yml` | Checks the site, and publishes `site/` to GitHub Pages once it is finished |

The build's source files, the Studio model and the step-by-step instructions, are sold on [Gumroad](https://navat.gumroad.com/l/build-neil), so they are not in this repository and the site never serves them. The LEGO® parts list is free: `site/parts/`.

## The media

Put the files in `site/media/` under these names. `scripts/encode_media.sh` makes each one from a raw file, at the right size, and warns when a file is over its budget.

| File | What it shows | Format | Budget |
|---|---|---|---|
| `hero.mp4`, `hero.jpg` | The parts fall, become the real Neil, and Neil dances | 16:9, about 12 s, loops | 3 MB |
| `mcp-cup-lifting.mp4`, `.jpg` | The LLM agent lifts a cup | 16:9, 10 to 20 s, no sound | 3 MB |
| `vla-cup-lifting.mp4`, `.jpg` | The VLA lifts a cup | 16:9, 10 to 20 s, no sound | 3 MB |
| `neil-photo.jpg` | Neil from above | 4:5 portrait, 1280 x 1600 | 400 KB |
| `assembly.mp4`, `.jpg` | The whole build, fast | 16:9, about 10 s, no sound | 3 MB |
| `neil-render.png` | Neil's digital model, from BrickLink Studio | 4:3, transparent background, 1600 x 1200 | 500 KB |
| `neil-model.glb` | The same model in 3D, which visitors turn with the mouse or a finger | glTF binary, a shell made by `scripts/glb_to_shell.py` | 3 MB, about 1.9 MB as served |
| `og-image.jpg` | The picture that links to the site show on social media: the hero's title next to the render, made from `scripts/og-card.html` | 1200 x 630 | 400 KB |

The `.jpg` next to each video is its poster: the frame people see before it plays, and the only frame they see if they asked their device to reduce motion.

```bash
scripts/encode_media.sh hero   raw/hero.mov
scripts/encode_media.sh clip   raw/agent-cup.mov  mcp-cup-lifting
scripts/encode_media.sh photo  raw/neil.jpg
scripts/encode_media.sh render raw/neil-studio.png
scripts/encode_media.sh og     raw/og-card.png

# Overhead footage, which comes out portrait, turned a quarter turn and played 3.5 times faster:
ROTATE=ccw SPEED=3.5 scripts/encode_media.sh clip raw/agent-cup.mp4 mcp-cup-lifting

# Footage with a stray edge, such as a black sliver down its left side: keep w:h:x:y of the frame
# (here 8 px off the left of a 1920x1080 frame)
CROP=1912:1080:8:0 scripts/encode_media.sh hero raw/hero.mov
```

The social card is a page, `scripts/og-card.html`, in the site's fonts and colors. Change its words there, then take a 1200 x 630 screenshot of it and encode that. On a Mac, Chrome is `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"`.

```bash
google-chrome --headless=new --hide-scrollbars --force-device-scale-factor=1 --window-size=1200,630 \
  --screenshot="$PWD/raw/og-card.png" "file://$PWD/scripts/og-card.html"
scripts/encode_media.sh og raw/og-card.png
```

When shooting:

- Shoot landscape, with the robot near the middle: the encoder crops to 16:9 from the center. The robot's overhead camera records portrait; `ROTATE=ccw` (or `cw`) turns its footage on its side first, which a view from above allows.
- Keep clips short. A long run can play faster: `SPEED=3.5` turns 70 seconds into 20, and drops the sound.
- The hero: show the real robot within about 4 seconds, and frame the real shot like the render, at the same angle and distance, so that the fade turns the model into the robot. For its poster, pick a frame of the real robot with `POSTER_AT`.
- The clips loop, so let the last frame come back close to the first.
- The demos put the agent's cup lift next to the VLA's, one video per method. Film both with the same cup, table and camera position, so the comparison is fair.
- No faces, screens, location data or LEGO logos.
- The hero plays muted. If the dance has music, encode it with `KEEP_AUDIO=1` and set `data-sound="on"` on its `.media` element to show a sound button.

The 3D model has a poster too: `neil-render.png`, which stays for visitors without WebGL or who save data, so keep the two in step. Make the model again whenever the Studio model changes. It takes two steps. `ldraw_to_glb.py` reads the `.io`, takes the part shapes from the LDraw parts library, [complete.zip](https://library.ldraw.org/library/updates/complete.zip), unzipped, and writes a model with every part named and placed. That file gives the build away, so it goes to `raw/`, which git ignores, and never into `site/`. Then `glb_to_shell.py`, in [Blender](https://www.blender.org) 4.2 or later, fuses the parts into one simplified outer surface with no part names, part boundaries or hidden pieces. That shell is what the site serves:

```bash
python3 scripts/ldraw_to_glb.py "hardware/Neil robot.io" raw/neil-parts.glb --ldraw ~/ldraw
blender -b --factory-startup -P scripts/glb_to_shell.py -- raw/neil-parts.glb site/media/neil-model.glb
```

The shell takes about a minute. `check_site.py` fails if `site/` holds a model file, or a 3D model with more than one node or with names.

## Before going live

1. **Media.** Every file in the table above is in `site/media/`.
2. **Facts to confirm.** Each TBC marker is an element with `class="tbc"` and a `data-tbc` attribute naming the task in the private plan that settles it. Replace the text, then remove the class and the attribute.
3. **The waitlist.** Set it up as [waitlist/README.md](waitlist/README.md) says, then fill in `waitlistEndpoint` in `site/assets/js/config.js`, and the contact address as its two halves, `contactUser` and `contactDomain`. `contact.js` joins them in the page, so the address is whole in none of the site's files, where bots collect addresses, and `check_site.py` fails if a file of `site/` holds it whole. Without JavaScript, the privacy notice spells it out.
4. **Analytics.** Sign up for [Umami Cloud](https://cloud.umami.is) with the project's Google account, on the free Hobby plan, and choose the EU region: the privacy notice's "Counting visits" section says the counts stay in the EU for six months, so change it if the region or the plan differs. Add the website `neil-robot.github.io`, and put its website ID in `umamiWebsiteId` in `config.js`. Umami counts the visits and the waitlist sign-ups by the site they came from. Give each launch post its own tag, such as `https://neil-robot.github.io/?utm_source=hn`, and Umami also counts by tag; the waitlist sheet's `page` column keeps the tag of each sign-up.
5. **Review.** A teacher and someone new to robotics read the preview.
6. **No build files.** The Studio model and the instructions are sold on Gumroad, so they never go into this repository.
7. **Check.** `python3 scripts/check_site.py --strict` passes, with `SITE_BLOCKED_TERMS` set to the value of the repository secret. It refuses while any build file is in the repository.

## Deploy

Every push to `main` runs the workflow. It fails if the site breaks a rule (a blocked term, or "LEGO" in a title, a heading or a file name). If nothing is broken but the site isn't finished (TBC markers, missing media, an empty waitlist endpoint), it publishes nothing and still passes, with the unfinished items in its log. Once the site is finished, it publishes `site/`.

To go live:

1. **Settings → Secrets and variables → Actions → New repository secret:** `SITE_BLOCKED_TERMS`, with the value from the private plan.
2. **Settings → Pages → Source: GitHub Actions.**
3. Push to `main`, or run the workflow by hand.

On GitHub's free plan, Pages serves only public repositories, which is why this one is public. For a custom domain later, add `site/CNAME` and set the domain under Settings → Pages.

GitHub Pages has a soft limit of 100 GB of traffic a month. Every visitor loads the hero video, so keep it within its 3 MB. The other videos load only as they come near the screen, and not at all for visitors who save data or reduce motion. The 3D model also loads only when it comes into view, and not for visitors who save data; for those who reduce motion, it stays still until they turn it.

## Rules for the content

- Use "LEGO" only as an adjective, as in "LEGO® SPIKE™ Prime elements". Never put it in a title, a heading, a name or a file name, and never show a LEGO logo. Treat "Raspberry Pi" with the same care. The footer carries the trademark notice. `check_site.py` checks titles, headings and file names.
- The site sets no cookies and loads nothing from other servers apart from Umami's counting script: the fonts, the videos and the 3D model are served from here.
- The fonts are Barlow, Barlow Condensed and Atkinson Hyperlegible Mono, under the SIL Open Font License (`site/assets/fonts/OFL-*.txt`).

## License

The code is licensed under the [Apache License 2.0](LICENSE), and the content (the text, images and videos) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Neil's design, its 3D model and the build files sold on Gumroad are all rights reserved. [LICENSES.md](LICENSES.md) says which files are which.
