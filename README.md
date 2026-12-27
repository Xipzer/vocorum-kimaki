# Kimaki, with changes for Vocorum

[Kimaki](https://github.com/remorses/kimaki) is written by Tommy D. Rossi (remorses). This package is his Kimaki with changes for [Vocorum](https://github.com/Xipzer/vocorum), which installs and updates it by itself. You do not need to install it by hand.

He does not support this version. Please report its faults to Vocorum: https://github.com/Xipzer/vocorum/issues

What is different:

- The agent's thoughts and tools are shown live in Vocorum, and its queue, jobs, pages and Briefings.
- Interrupt, Queue and Fork for a message to an agent at work, and Resume after a stop.
- Projects, sessions and linked agents across your computers, from the app.
- Every few minutes it asks Claude and ChatGPT what your plans have left, with your own login, and counts what a key has spent. Your hub's owner sees that, with the email of the login and the last four characters of a key. Keys and logins themselves are never sent there. `KIMAKI_PLAN_REPORT=0` in its environment stops it; Vocorum then cannot say when a sign-in ends, nor change it.
- Your sign-ins are kept. Every four minutes it looks at each one you saved, also those not in use, and renews what runs out in the next minutes, at its own maker and with that sign-in. For Claude, what comes back is first written to a file only you can read, beside OpenCode's own, so that a cut line does not cost you the sign-in. Claude ends a sign-in after about four weeks all the same: Vocorum says when. An hour before the one in use ends, or once it no longer works, Kimaki goes on with another sign-in of yours to the same maker, if you saved one; `KIMAKI_NEXT_LOGIN=0` in its environment stops that.
- In Vocorum you choose which sign-in or key is used, and remove one. At the limit of a plan Kimaki never changes to another account by itself.
- A terminal of this computer in Vocorum, on Linux and macOS, for your hub's owner alone and over your private network. It is off until you turn it on in the app with your passkey, and each opening asks for the passkey again. It ends after 15 minutes without a key pressed, after 2 hours, or when Kimaki stops, and what was started in it ends with it. On a Mac, or a Linux without systemd, a program goes on that detached itself, or that was still running when you typed `exit`. Your hub keeps each line that was run, with secrets masked, and nothing of what was shown; in the old bash of a Mac not one that you keep out of its history. `kimaki terminal never-from-app` on the computer keeps the app from turning it on. It uses node-pty by Microsoft, as packed by Simon Lydell.
- Claude keeps a chat ready for an hour instead of five minutes. Keeping it costs 2x instead of 1.25x of the normal price once, so a short chat with no pause costs a little more, and one with pauses less. A time of your own in OpenCode's settings for Claude stays (`"cache": { "ttl": "5m" }`).
- While an agent sleeps or waits for other agents, it sends the model the chat once more by itself, with a short question of its own, so that it stays ready. Most of that is charged at the lower price for what is kept. It does so with that hour about every 54 minutes, for up to 8 hours, else every 4 minutes, for up to 45 minutes of sleep or 90 of waiting. When the waiting is over and the chat is large (100,000 tokens for an agent that leads others, 500,000 for any other), it has the chat summed up, and the agent goes on from that. All this uses your plan or key. `KIMAKI_KEEP_WARM=0` in its environment stops both.
- An agent says in the chat what it changed in your code. It puts a change on a public page, or an app of yours on the open internet, only when you ask for it or say yes. `/diff` puts the change on a public page: anybody with the link can read it.
- A voice message is turned into text by your own Whisper server, your ChatGPT plan or your key. Without one it goes to your hub, never to Kimaki's author.
- It fetches no install script by itself. Without OpenCode on the computer it stops and says how to install it.
- No usage statistics go to the makers of Kimaki or Vocorum.

Kimaki is under the MIT licence, and so are the changes. See LICENSE.
