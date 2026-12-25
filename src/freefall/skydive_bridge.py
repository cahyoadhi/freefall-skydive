"""Backwards-compatible re-export of `freefall.nimbus_bridge`."""

from .nimbus_bridge import *  # noqa: F401,F403

if __name__ == "__main__":
    raise SystemExit(main())  # noqa: F405
