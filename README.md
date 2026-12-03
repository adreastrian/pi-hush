# Hush for Pi

Hush folds each turn’s tool activity into one row above the reply. It changes what Pi displays, not what tools run or what Pi records in the session.

## Install Hush

Use Pi 1.7.0 or later. To try Hush for one session, run:

```sh
pi -e git:github.com/adreastrian/pi-hush
```

To load Hush in every session, install it and restart Pi:

```sh
pi install git:github.com/adreastrian/pi-hush
```

## Choose how much activity to show

In Grouped mode, click the activity row to show or hide that turn’s details. Press **Ctrl+O** to toggle all tool details.

Run `/hush` to open the mode picker. Use `/hush grouped` or `/hush zen` to set the mode directly. Zen hides the row, but **Ctrl+O** still reveals the tool details.

Hush saves your choice in `hush.json` in Pi’s agent directory (`~/.pi/agent` by default). To use Zen for one launch without changing your preference, pass `--hush-zen`.
