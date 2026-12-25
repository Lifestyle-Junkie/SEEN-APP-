-- Permit video attachments on verified meetup reviews.
ALTER TABLE review_media
  DROP CONSTRAINT IF EXISTS review_media_media_type_check;

ALTER TABLE review_media
  ADD CONSTRAINT review_media_media_type_check
  CHECK (media_type IN ('photo','voice','video'));
