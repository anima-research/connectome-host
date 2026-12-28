- The web UI serves `index.html` and the `/curve` page with `cache-control: no-store`,
  so a tab Chrome restores after a restart loads the current page, not a cached
  one. Reload open console tabs once after upgrading: they hold the old copy.
