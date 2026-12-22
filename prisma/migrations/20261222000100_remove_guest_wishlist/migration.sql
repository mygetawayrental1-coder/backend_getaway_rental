-- Guests have no dashboard (product model): remove the wishlist table.
-- Wishlist API routes/controller were removed in the same change.
DROP TABLE IF EXISTS "Wishlist";
