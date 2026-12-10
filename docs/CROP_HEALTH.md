# Satellite crop health (Sentinel-2 NDVI)

**Crop health** in the menu shows the vegetation index (NDVI) of each zone from the free Copernicus Sentinel-2 satellites. It needs a farm set up on the real map (Farm setup); the demo farm has no location.

## How it works

1. The page asks Element 84's Earth Search (a public STAC catalogue of Sentinel-2 on AWS) for passes over the farm in the last 120 days, and keeps one image per day from a tile that covers the whole farm.
2. For the chosen pass, the browser reads only the part of the red (B04), near-infrared (B08) and scene classification (SCL) images that covers the farm. They are Cloud-Optimised GeoTIFFs, so this is a few kilobytes, not the 190 MB file.
3. NDVI = (NIR − red) / (NIR + red) for each 10 m × 10 m pixel. Pixels that the scene classification marks as cloud, cloud shadow, cirrus, snow or no data are left out (grey on the map).
4. For each zone the page works out the average, the 10th percentile, the share of cloud-free pixels and the "weak" share: pixels more than 0.15 below the zone's own average.
5. **Save to history** stores only those figures (not the images) on the farm. If the farm itself is cloudy on the newest pass, the page moves on to the next clear one.

When a zone's NDVI falls by 0.10 or more between the last two saved images where at least half the zone was cloud-free, the alert **"crop health dropped (satellite)"** is raised. It clears when a later image shows the zone recovered, or it can be resolved by hand (for example after a harvest or pruning).

## Reading the values

- Below 0.2: bare soil, roads, buildings. Water is negative.
- 0.2–0.5: sparse, young or stressed crops. Orchards with bare soil between the rows also read here.
- Above 0.6: dense, healthy canopy.

Checked against known places on real images: central Athens 0.20, the National Garden 0.59, open sea −0.25.

## Notes

- Images arrive every 2–5 days; clouds often hide the farm in winter.
- Earth Search has already removed the +1000 brightness offset of newer images (property `earthsearch:boa_offset_applied`); the code applies the offset only when that flag is absent.
- The images come straight from AWS to the browser, so this works in the server version and in the browser-only copy alike. The server only stores the per-zone results.
- Data: Copernicus Sentinel-2 (ESA), free and open. Catalogue: Element 84 Earth Search.
