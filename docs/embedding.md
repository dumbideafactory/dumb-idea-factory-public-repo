# Putting the page on your website

The public page is made to be shown inside your team's website, in a frame. A frame (an
`iframe`) is a box in one web page that shows another page. The server lets any website frame
the public page. It lets no website frame the operator page.

## The two addresses

| Address | When it works |
| --- | --- |
| `https://YOUR-SERVER/track/` | Always, on every hostname of your server. |
| `https://track.example.org/` | When `TRACK_HOST` is set to `track.example.org`: the page sits at the root of a hostname of its own ([hosting.md](hosting.md)). |

Both serve the same page, with the same headers. Either one can go in the frame.

## A frame that works

```html
<iframe src="https://track.example.org/" title="Live trip tracker"
        width="980" height="700" style="display: block; border: 0"></iframe>
```

Give the frame a `title`: screen readers announce it.

The page has two layouts, and the frame's own width decides which one it shows:

- **Wide**, from 760 pixels wide: the map on the left, a 400-pixel panel on the right, both
  filling the frame.
- **Narrow**, under 760 pixels: one column at its natural height. First the map, 300 pixels tall
  with the route bar inside it, then the panel.

A site whose frame can be wide or narrow can switch the height on the frame's own width, with a
container query:

```html
<div class="tracker-box">
  <iframe class="tracker" src="https://track.example.org/" title="Live trip tracker"></iframe>
</div>
```

```css
.tracker-box { container-type: inline-size; max-width: 980px; }
.tracker { display: block; width: 100%; height: 1160px; border: 0; }
@container (min-width: 760px) { .tracker { height: 700px; } }
```

## Sizes that work

The comments in `server/public/track/track.css` hold the measurements below.

### Wide: 980 x 700

The page is made for a frame of 980 x 700 pixels.

- It never scrolls inside that frame. The speedometer gives up height when the panel has more to
  show.
- A banner of up to three lines fits. While one is up, the next-stop card keeps its distance but
  drops its place line, so that the speedometer keeps some size.
- After the finish, the speedometer still has room.

Keep the frame at least 700 pixels tall. From 620 to 699 pixels tall, the speedometer stops
shrinking and the panel scrolls. Under 620 pixels tall, the panel scrolls beside the map.

### Narrow: 320 x 1,160

The narrow page grows with its text, and it has no way to tell your page its height. So a frame
of a fixed height has to allow for the tallest state.

| Measured at 320 pixels wide | Height |
| --- | --- |
| The tallest states, with a banner of up to 50 characters and the "Reconnecting" note | 1,147 and 1,151 pixels |
| The same, with the ahead-or-behind label on a row of its own | 16 pixels more |
| A banner of 140 characters, which takes four lines | 1,179 pixels |
| After the finish: three drivers | 804 pixels |
| After the finish, with a banner of one line, or of two | 843, or 859 pixels |

So a frame of 320 x 1,160 holds the tallest ordinary states with a banner of up to 50
characters. It is a few pixels short when the ahead-or-behind label also needs a row of its own,
and for longer banners. Below the page, a taller frame shows the page's own dark background. The
measurements used the stop and place names of the plan that ships.

Keep banners to about 50 characters, as the operator's tools advise. They allow up to 140.

### Try a size

`npm run demo:page` ([quick-start.md](quick-start.md)) frames the page as a website would. Its
links page is the address that ends in `/dev`. It has every state framed at 980 x 700 and at 320
wide, and it links the tallest states, for sizing a narrow frame. Its `/embed` address frames
any size: `/embed?w=980&h=700`, or `/embed?w=320&h=auto` for a frame that follows the page's
height.

## The "Full screen" link

Inside a frame, and only there, the page shows a **Full screen** link at the foot of its panel.
It opens the page's own address, without any query, in a new tab: `/track/`, or the root of the
`TRACK_HOST` hostname, whichever the frame shows.

## Scrolling over the map

Inside a frame, the map leaves scrolling to your page. One finger, or the scroll wheel alone,
moves your page and not the map. Two fingers, or the scroll wheel with Ctrl held (⌘ on a Mac),
move the map. These are MapLibre's cooperative gestures, which the page turns on when it is
framed (`server/public/track/track.js`).

## A sandbox, if you use one

The `sandbox` attribute of a frame takes rights away from the page inside it. You do not need
one. If you add one, give the page these rights:

| Right | Why |
| --- | --- |
| `allow-scripts` | Required. The page needs JavaScript. |
| `allow-popups` | For the **Full screen** link, which opens a new tab. |
| `allow-same-origin` | Optional. Without it the page has no origin of its own, so its requests for its own data count as coming from another site. The CORS header below lets them through. |

For example:

```html
<iframe src="https://track.example.org/" title="Live trip tracker" width="980" height="700"
        sandbox="allow-scripts allow-popups" style="display: block; border: 0"></iframe>
```

## The CORS header on the JSON answers

CORS (cross-origin resource sharing) is how a server tells a browser which other sites may read
its answers. The page's three data files are `feed.json`, `path.json` and `plan.json`, under
`/track/` or at the root of the `TRACK_HOST` hostname. They carry this header, and so do their
busy, error and hidden answers:

```
Access-Control-Allow-Origin: *
```

It is there for a frame sandboxed without `allow-same-origin`, whose page would otherwise be
refused its own data (`server/src/liveHttp.ts`). Nothing else carries it: not the page, not the
operator page, not the upload and operator routes, and not the rest of the API.

It also lets scripts on your own site read the feed, which is public anyway.
[published.md](published.md) describes every field. The format is not frozen: it changes when the
server and its page change together (contract 3 in `server/src/liveTypes.ts`). If you build on
it, check it after every update of your server.

## What a host page must not do

- **Never put a preview link in the frame**, or anywhere public. A preview link carries a
  `?pv=` token and shows drives the public page hides, such as a rehearsal. Share it with the
  team only.
- **Never frame the operator page**, `/track/admin.html`. The server forbids it
  (`X-Frame-Options: DENY` and `frame-ancestors 'none'`), so that no website can dress it up and
  collect clicks.
- **Never copy the page's files to your own site.** The page asks for its data next to its own
  address, so a copy on another site finds none. Frame the server's page instead.
- **Never sandbox the frame without `allow-scripts`.** Without JavaScript the page shows only
  "The live tracker needs JavaScript."
- **Never make the frame smaller than the sizes above.** The page then scrolls inside the frame.
- **Never put a cache of your own in front of the page's data** that keeps it longer than the
  server says. The server allows `feed.json` and `path.json` to be kept for 5 seconds. It lets no
  shared cache keep `plan.json`, so that no copy held in between can undo a hide for new visitors.

The page asks search engines not to list it (`X-Robots-Tag: noindex`). Your own page is the one
people find.
