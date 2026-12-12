-- The search and category filters of every catalog query, over _catalog_base as b. :q_tokens are the words of the search,
-- already lower case, folded and escaped for LIKE (the server does it: a % or _ typed by a person is a letter);
-- every word must be in the text. :q_digits, when the search reads as a GTIN typed with spaces, dashes or dots, also
-- finds the product by the digits.
(
  CARDINALITY(:q_tokens::text[]) = 0
  OR NOT EXISTS (
    SELECT 1 FROM unnest(:q_tokens::text[]) AS t(tok) WHERE b.hay NOT LIKE '%' || t.tok || '%' ESCAPE '\'
  )
  OR (:q_digits::text <> '' AND b.ean LIKE '%' || :q_digits::text || '%')
)
AND (:category::text = '' OR b.category = :category::text OR b.category_id = :category::text)
