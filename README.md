# Power Outage Schedule

A GNOME Shell extension (48–50) that shows the hourly power outage schedule
(графік погодинних відключень) of your queue in the top panel. The data comes
from the [kolybude.com partner API](https://kolybude.com/partner-api), which
collects the schedules of 22 regions of Ukraine from the distribution companies.

![menu](docs/menu.png)

- **Panel:** a bolt icon when the power is on, a crossed one during an
  outage, and the time of the next change ("Off at 16:00", "On at 19:00") or
  the time left until it. The icon turns yellow shortly before an outage and
  red during one.
- **Menu:** the current state, the outages of today and tomorrow (the past
  ones are dimmed, the current one is highlighted), when the schedule was last
  updated, "Refresh now" and "Settings".
- **Notifications:** N minutes before an outage, when the schedule for
  today or tomorrow is published or changed, and optionally when an outage is
  over.
- **Offline:** the last schedule is kept in `~/.cache/outage-schedule`. If an
  update fails, the menu keeps showing the last schedule and says when it was
  fetched.

All times are Kyiv time, as the API gives them. An outage that runs to
24:00 while tomorrow is not yet published is shown as "Off till 00:00+",
because it may go on.

## Install

```sh
git clone https://github.com/gvsheva/gnome-shell-outage-schedule
cd gnome-shell-outage-schedule
make
ln -s "$PWD" ~/.local/share/gnome-shell/extensions/outage-schedule@gvsheva
```

On Wayland the shell finds a new extension only after you log out and back
in. Then enable it:

```sh
gnome-extensions enable outage-schedule@gvsheva
gnome-extensions prefs outage-schedule@gvsheva
```

## Settings

- **API access:** the `client_id` and `client_secret` of the partner API. They
  are stored in the login keyring (libsecret), not in GSettings. Press Enter or
  the ✓ button to save them, then "Check" to verify them. A successful check
  also loads the list of queues of the region.
  To store the credentials without the preferences window, for example before
  the shell has picked up the extension, run `tools/store-credentials.sh`.
- **Region** and **queue** (subqueue, e.g. `3.1`). For the queue of your
  address, see the website of your distribution company, for example
  [hoe.com.ua](https://hoe.com.ua/shutdown/queue) for Khmelnytskyi.
- How often to fetch the schedule (default every 10 minutes), the panel text,
  and the notifications.

`tools/check-api.js [region] [queue]` prints what the API returns for the
credentials in the keyring:

```
$ gjs -m tools/check-api.js khmelnytskyi 3.1
```

## Development

```sh
make            # compile the schema and translations
make lint       # ESLint with the GNOME rules (npm ci first)
make test-unit  # schedule logic: times, DST, merging, state, changes
make test       # + prefs on a Broadway display + headless GNOME Shell with an API stand-in
make pot        # refresh po/ after changing strings
make pack       # build the .shell-extension.zip
```

`tools/nested.sh` opens GNOME Shell in a window (the devkit, package
`mutter-dev-bin`) with only this extension enabled. Use it to look at a
change without logging out. It does not touch your dconf. It takes the
credentials from the keyring, because the nested shell cannot reach the
keyring itself.

The headless test (`tests/run.sh`) runs a real `gnome-shell --headless` with
a throwaway HOME, the keyfile GSettings backend and a private runtime dir. It
does not touch your dconf, your keyring or the real API. The test writes
`docs/menu.png`-style screenshots to `$OUT`.

## License

GPL-2.0-or-later
