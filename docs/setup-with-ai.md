# Set it up with an AI assistant

An AI assistant, such as Claude or ChatGPT, can walk you through the setup one step at a time,
answer your questions in plain words, and explain what a screen or an error means. It cannot
press the buttons for you, and it must never see your keys.

## How to use it

1. Open your AI assistant in a browser or its app.
2. Copy the whole message in the box below, paste it in, and send it.
3. Answer its questions. Tell it what you see on your screen, or send it a screenshot. Black out
   the keys first.

```
I am setting up the Cannonball Real Time Tracker for my team. It is an open-source live tracker
that shows our car on a map during a long drive, such as New York to Los Angeles.
I am not a programmer. Please guide me through the setup one step at a time.

The setup guide is the file docs/start-here.md in this repository:
https://github.com/dumbideafactory/dumb-idea-factory-public-repo
Please read it first, and follow it in its order. If you cannot open links, tell me, and I will
paste the page in.

Other pages you may need, in the same folder (docs/): phones.md (setting up the phones),
settings.md (the run's settings), your-route.md (only if we do not drive New York to Los
Angeles), runbook.md (rehearsal and run day), embedding.md (putting the page on our website),
hosting.md (the same server set up by hand), route-manager.md (the crew app, which needs
someone who can build an iPhone app).

How I would like you to help:
- Give me one step at a time, and wait until I say it worked before the next one.
- Use plain words. When a step uses a technical word, say what it means.
- When I tell you what I see, or send a screenshot, tell me what it means and what to do next.
- Never ask me for my operator key or my upload key, and never write a key for me: a key must be
  made on my own computer, as step 1 of the guide says. If I paste a key by mistake, tell me to
  make a new one.
- Do not invent buttons, settings or commands. If the guide does not cover something, say so,
  and point me to the project's issues on GitHub.
- When a step needs the command line (Terminal on a Mac, PowerShell on Windows), give me the
  exact line to paste, and tell me what I should see after it.

First, ask me: which computer I use (Mac or Windows), which phones ride in the car (iPhone or
Android), whether we drive New York to Los Angeles or a route of our own, whether I already have
a Render account, and when we leave.
```

## With a coding assistant

A coding assistant that works in a copy of the code, such as Claude Code, reads
[AGENTS.md](../AGENTS.md) by itself. It can also run the command-line steps of
[runbook.md](runbook.md) with you: the rehearsal on the public page, the clean-up after it and the
checks before the run. Ask it:

```
Read docs/start-here.md and docs/runbook.md, then help me set up and rehearse our tracker.
Keep the keys in server/.env and never print them.
```

## Keep your keys safe

- The **operator key** opens the operator page. Anyone who has it can hide your car, start or
  finish your run, or take a phone off the map.
- The **upload key** lets a phone put positions on your map.

Neither belongs in a chat, an e-mail, a screenshot or an issue. If one got out, make a new one
and put it in Render's **Environment** page. A new upload key means setting up every phone
again.
