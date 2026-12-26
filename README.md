# Pilly

Pilly is a GNOME Shell extension that adds a Dynamic Island–style pill notch near the top center of the screen, replacing the default top-bar clock and system pop-ups with a compact, interactive status hub.

## Features

- **Top-bar clock replacement:** Hides the default GNOME top-bar date/time button while active and displays the current time in 24-hour format centered inside the pill.
- **Hover-expanded time & date card:** Hovering over the pill smoothly expands it into a rounded rectangle showing the 24-hour time on the left, a time-of-day icon in the centre (sunrise, sun with clouds, sunset, or moon), and the full weekday name and written date (e.g. `23rd of November`) stacked on the right.
- **Live media playback & audio-reactive waveform:** When music, video, or browser audio is playing (via MPRIS), the compact pill displays the app icon on the left and a 6-band audio-reactive waveform on the right. Hovering expands it to show the app icon, song/video/tab title, seekable track bar with timestamps, and back, play/pause, and skip controls.
- **Scrollable expanded views:** Scrolling with a mouse wheel or trackpad slides horizontally between expanded views (Time & Date and Media) inside the notch without changing or clipping its background.
- **Laptop charging indicator:** Automatically detects when a laptop is plugged in and charging, shifting the time to the right and displaying a battery icon on the left surrounded by a thin green progress ring reflecting the current charge level.
- **Native OSD override:** Suppresses GNOME's default bottom-center OSD pop-ups for volume, screen brightness, and microphone state changes so feedback stays inside the pill.
- **Compact colour-coded action views:** Briefly replaces the idle clock (without expanding the pill) with an icon-led, colour-coded status view for:
  - Brightness level changes (with progress bar and percentage)
  - Volume level changes (with progress bar and percentage)
  - Volume muted / unmuted
  - Microphone muted / unmuted
  - Caps Lock enabled / disabled
  - Num Lock enabled / disabled
  - Wi-Fi enabled / disabled
  - Bluetooth enabled / disabled
  - Power mode changes (Performance, Balanced, Power Saver)
  - Night Light enabled / disabled
  - Do Not Disturb enabled / disabled
  - Aeroplane mode enabled / disabled
- **Fullscreen & display awareness:** Automatically hides in fullscreen apps and adjusts cleanly for monitor or display-scale changes.
