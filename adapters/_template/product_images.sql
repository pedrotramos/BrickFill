-- BrickFill adapter template: OPTIONAL v_product_images (contract v2). The images the retailer already has, one row per
-- image. A product that has some is skipped by image collection, and a new image can be compared with the current one.
-- No image data? Delete this file: the adapter stays valid.
-- Return every column with these exact names (order does not matter; extra columns are dropped).
SELECT
  CAST(NULL AS STRING) AS product_id,            -- TODO NOT NULL. Same id as v_products.product_id
  CAST(NULL AS INT)    AS position,              -- TODO NOT NULL. 1 is the cover; no two images share a position
  CAST(NULL AS STRING) AS image_url,             -- TODO NOT NULL. https URL
  CAST(NULL AS INT)    AS width,                 -- optional. Pixels
  CAST(NULL AS INT)    AS height                 -- optional. Pixels
FROM {{source}}.your_images_table                -- TODO
