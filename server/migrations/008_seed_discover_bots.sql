-- Seed the existing 12 Discover demo profiles into Railway as non-login bot accounts.
-- Safe to re-run: unique demo emails prevent duplicate accounts.
INSERT INTO users (id,email,password_hash,is_active,role,account_type,created_at,updated_at)
VALUES
  (gen_random_uuid(),'bot+maya@seen.demo','BOT_ACCOUNT_NO_LOGIN',TRUE,'user','bot',NOW(),NOW()),
  (gen_random_uuid(),'bot+jordan@seen.demo','BOT_ACCOUNT_NO_LOGIN',TRUE,'user','bot',NOW(),NOW()),
  (gen_random_uuid(),'bot+camila@seen.demo','BOT_ACCOUNT_NO_LOGIN',TRUE,'user','bot',NOW(),NOW()),
  (gen_random_uuid(),'bot+ethan@seen.demo','BOT_ACCOUNT_NO_LOGIN',TRUE,'user','bot',NOW(),NOW()),
  (gen_random_uuid(),'bot+sophia@seen.demo','BOT_ACCOUNT_NO_LOGIN',TRUE,'user','bot',NOW(),NOW()),
  (gen_random_uuid(),'bot+noah@seen.demo','BOT_ACCOUNT_NO_LOGIN',TRUE,'user','bot',NOW(),NOW()),
  (gen_random_uuid(),'bot+isabella@seen.demo','BOT_ACCOUNT_NO_LOGIN',TRUE,'user','bot',NOW(),NOW()),
  (gen_random_uuid(),'bot+miles@seen.demo','BOT_ACCOUNT_NO_LOGIN',TRUE,'user','bot',NOW(),NOW()),
  (gen_random_uuid(),'bot+ava@seen.demo','BOT_ACCOUNT_NO_LOGIN',TRUE,'user','bot',NOW(),NOW()),
  (gen_random_uuid(),'bot+lucas@seen.demo','BOT_ACCOUNT_NO_LOGIN',TRUE,'user','bot',NOW(),NOW()),
  (gen_random_uuid(),'bot+nina@seen.demo','BOT_ACCOUNT_NO_LOGIN',TRUE,'user','bot',NOW(),NOW()),
  (gen_random_uuid(),'bot+kai@seen.demo','BOT_ACCOUNT_NO_LOGIN',TRUE,'user','bot',NOW(),NOW())
ON CONFLICT (email) DO NOTHING;

INSERT INTO profiles (user_id,username,display_name,bio,age,location,avatar_url,created_at,updated_at)
SELECT u.id,v.username,v.display_name,v.bio,v.age,v.location,v.avatar_url,NOW(),NOW()
FROM users u
JOIN (VALUES
  ('bot+maya@seen.demo','maya.sunny','Maya','Weekend beach walks, little coffee shops, and spontaneous road trips. Looking for genuine conversation and good energy. I love finding a new brunch spot, spending time near the water, and making everyday plans feel like little adventures.',25,'Fort Lauderdale','https://i.pravatar.cc/600?img=47'),
  ('bot+jordan@seen.demo','jordancreates','Jordan','Creative director who loves live music, trying new restaurants, and finding the best hidden spots in the city. Weekends usually involve a concert, a camera, or looking for somewhere I have never eaten before.',27,'Miami','https://i.pravatar.cc/600?img=12'),
  ('bot+camila@seen.demo','cami.outdoors','Camila','Pilates in the morning, tacos after work, and always planning the next little adventure. I am happiest outdoors, trying a new recipe, or finding a cozy spot to catch up with friends.',24,'Hollywood','https://i.pravatar.cc/600?img=44'),
  ('bot+ethan@seen.demo','ethan.miles','Ethan','Engineer by day, amateur chef by night. I enjoy good food, long drives, and conversations that go somewhere. Always testing a new recipe, exploring a new place, or planning a low-key weekend.',26,'Boca Raton','https://i.pravatar.cc/600?img=13'),
  ('bot+sophia@seen.demo','sophia.artsy','Sophia','Art museums, vintage finds, sunset views, and making playlists for every occasion. I like slow mornings, exploring creative neighborhoods, and collecting memories from little trips around South Florida.',23,'Miami Beach','https://i.pravatar.cc/600?img=49'),
  ('bot+noah@seen.demo','noah.fitlife','Noah','Fitness, photography, and finding new food spots. Big fan of low-pressure plans and good conversation. Usually outside on a trail, looking for a new coffee shop, or working on a photography project.',28,'Davie','https://i.pravatar.cc/600?img=14'),
  ('bot+isabella@seen.demo','bella.books','Isabella','Bookstores, brunch, beach days, and trying something new every month. Here for real connections. My ideal day is a new restaurant, a walk through a pretty neighborhood, and a playlist that lasts the whole drive home.',26,'Plantation','https://i.pravatar.cc/600?img=45'),
  ('bot+miles@seen.demo','miles.designs','Miles','Designer, sneaker enthusiast, and always down to explore somewhere new. Coffee is my love language. I am into design, live shows, discovering local spots, and making spontaneous plans.',25,'Pompano Beach','https://i.pravatar.cc/600?img=15'),
  ('bot+ava@seen.demo','ava.sunsets','Ava','Dog person, sunset chaser, and fan of meaningful conversations. Let’s find a new favorite place. I love weekend markets, road trips, and a good movie recommendation.',24,'Coral Springs','https://i.pravatar.cc/600?img=48'),
  ('bot+lucas@seen.demo','lucas.curieux','Lucas','Entrepreneur, weekend cyclist, and curious about just about everything. Always learning something new. I enjoy thoughtful conversations, finding local hidden gems, and staying active without taking life too seriously.',29,'Weston','https://i.pravatar.cc/600?img=16'),
  ('bot+nina@seen.demo','nina.travels','Nina','A little fashion, a little travel, and a lot of trying new places. Looking for someone intentional. I love a beautiful dinner spot, weekend getaways, and meeting people who are curious about life.',27,'Aventura','https://i.pravatar.cc/600?img=43'),
  ('bot+kai@seen.demo','kai.bythewater','Kai','Ocean lover, music fan, and amateur photographer. Better at planning adventures than choosing a movie. Most weekends I am near the water, checking out live music, or trying a new place to eat.',26,'Fort Lauderdale','https://i.pravatar.cc/600?img=18')
) AS v(email,username,display_name,bio,age,location,avatar_url) ON u.email=v.email
ON CONFLICT (user_id) DO UPDATE SET username=EXCLUDED.username,display_name=EXCLUDED.display_name,bio=EXCLUDED.bio,age=EXCLUDED.age,location=EXCLUDED.location,avatar_url=EXCLUDED.avatar_url,updated_at=NOW();

INSERT INTO api_migrations (name) VALUES ('008_seed_discover_bots.sql') ON CONFLICT (name) DO NOTHING;
