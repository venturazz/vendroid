#!/bin/sh
# Test double for adb. Behaviour is driven by files in $FAKE_STATE (connected device list).
S="${FAKE_STATE:?}"
[ "$1" = "-s" ] && { SERIAL="$2"; shift 2; }
case "$1" in
  devices)
    echo "List of devices attached"
    [ -f "$S/connected" ] && while read -r d; do printf '%s\tdevice product:panther model:Pixel_7 device:panther transport_id:2\n' "$d"; done < "$S/connected"
    exit 0 ;;
  connect)
    case "$2" in 10.99.*) echo "failed to connect to '$2': Connection refused"; exit 1 ;; esac
    grep -qx "$2" "$S/connected" 2>/dev/null || echo "$2" >> "$S/connected"
    echo "connected to $2"; exit 0 ;;
  disconnect)
    [ -f "$S/connected" ] && grep -vx "$2" "$S/connected" > "$S/c.tmp"; mv "$S/c.tmp" "$S/connected" 2>/dev/null
    echo "disconnected $2"; exit 0 ;;
  kill-server|start-server) exit 0 ;;
  version) echo "Android Debug Bridge version 1.0.41"; exit 0 ;;
  install) echo "Performing Streamed Install"; echo "Success"; echo "$SERIAL $*" >> "$S/installs"; exit 0 ;;
  exec-out)
    if [ "$2" = "uiautomator" ]; then
      printf '%s' '<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="dev.test.views" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]"><node index="0" text="Tapped 0 times" resource-id="dev.test.views:id/counter" class="android.widget.TextView" package="dev.test.views" content-desc="" clickable="false" enabled="true" bounds="[100,200][980,320]" /><node index="1" text="Tap me &amp; see" resource-id="dev.test.views:id/button" class="android.widget.Button" package="dev.test.views" content-desc="" clickable="true" enabled="true" bounds="[340,1100][740,1260]" /><node index="2" text="" resource-id="" class="android.view.View" package="dev.test.views" content-desc="" clickable="false" enabled="true" bounds="[0,0][10,10]" /></node></hierarchy>'
      echo "UI hierchary dumped to: /dev/tty"
      exit 0
    fi
    if [ "$2" = "screenrecord" ]; then
      echo "$*" >> "$S/screenrecord"
      case "$*" in *"--size 720x"*) [ -f "$S/encoder_fail_720" ] && { echo "Encoder failed (err=-38)"; exit 1; } ;; esac
      # SPS, PPS, IDR, then a P frame every 100 ms (tiny fake H.264 Annex-B)
      printf '\000\000\000\001\147\102\300\037\332\001\000\000\000\001\150\316\074\200\000\000\000\001\145\210\204\000\063'
      i=0; while [ $i -lt 300 ]; do sleep 0.1; printf '\000\000\000\001\101\232\002\003'; i=$((i+1)); done
      exit 0
    fi
    printf '%s' 'iVBORw0KGgoAAAANSUhEUgAAADYAAAB4CAAAAACcfF4dAAAAMElEQVR4nO3LMQ0AAAwDoEqrf1X1sGQf/KQn0TRN0zRN0zRN0zRN0zRN0zRN037bALGhVFtM6r8xAAAAAElFTkSuQmCC' | base64 -d; exit 0 ;; # 54x120 grey PNG
  logcat)
    [ "$2" = "-c" ] && exit 0
    echo "11-25 10:00:00.100  100  100 I MyTag   : hello world"
    echo "11-25 10:00:00.200  100  100 D Noise   : debug noise"
    echo "11-25 10:00:01.123  100  100 E AndroidRuntime: FATAL EXCEPTION: main"
    echo "11-25 10:00:01.124  100  100 E AndroidRuntime: java.lang.IllegalStateException: boom"
    case "$*" in *" -d "*) exit 0 ;; esac
    exec sleep 60 ;;
  shell)
    shift
    if [ $# -eq 0 ]; then # persistent input shell: commands on stdin
      while read -r line; do
        echo "$line" >> "$S/input"
        [ -f "$S/inject_denied" ] && echo "java.lang.SecurityException: Injecting input events requires the caller to have the INJECT_EVENTS permission."
      done
      exit 0
    fi
    case "$1" in
      wm|"wm size") echo "Physical size: 1080x2400" ;;
      "wm density") echo "Physical density: 440" ;;
      "getprop ro.product.model") echo "Pixel 7" ;;
      "getprop ro.build.version.release") echo "16" ;;
      "getprop ro.build.version.sdk") echo "36" ;;
      "dumpsys activity"*) echo "  mResumedActivity: ActivityRecord{1 u0 dev.test.views/.MainActivity t5}" ;;
      dumpsys*) echo "    SurfaceOrientation: $(cat "$S/rotation" 2>/dev/null || echo 0)" ;;
      monkey) echo "Events injected: 1" ;;
      am) [ "$2" = "start" ] && { echo "$*" >> "$S/am"; echo "Starting: Intent { cmp=$4 }"; } ; exit 0 ;;
      pm)
        if [ "$2" = "list" ]; then
          # installed: the package asked for (unless not_installed) + extra_pkgs
          [ -f "$S/not_installed" ] || echo "package:$4"
          for p in $(cat "$S/extra_pkgs" 2>/dev/null); do case "$p" in *"$4"*) echo "package:$p" ;; esac; done
          exit 0
        fi
        echo "Success" ;;
      cmd)
        if [ "$3" = "resolve-activity" ]; then
          pkg=$(eval echo "\${$#}")
          [ -f "$S/no_launcher" ] && { echo "No activity found"; exit 0; }
          echo "priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false"
          echo "$pkg/.MainActivity"
          exit 0
        fi
        exit 0 ;;
      pidof) echo "4242" ;;
    esac
    exit 0 ;;
esac
echo "fake adb: unsupported $*" >&2; exit 1
