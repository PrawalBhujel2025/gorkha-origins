GORKHA ORIGINS — STATIC WEBSITE DEMO

FILES:
- index.html: Main one-page public website
- style.css: Responsive design and styling
- script.js: Mobile navigation, hero slideshow, lightbox modal, UPI copy
- manage/: Owner Management Console (accessible at /manage/)
  - manage/index.html: Login & Management Console (Inventory, Farmer Purchases, Sales, Profit Analytics)
  - manage/config.js: Paste your Supabase Project URL & Anon Key here for multi-device Cloud Sync
  - manage/supabase-schema.sql: PostgreSQL schema & Row-Level Security script for Supabase

MANAGEMENT CONSOLE (/manage) SETUP FOR MULTI-DEVICE CLOUD SYNC:
1. Create a free project at https://supabase.com
2. Open SQL Editor in Supabase and run the full script from manage/supabase-schema.sql
3. In Supabase -> Authentication -> Users, add your Owner Email & Password
   (In Authentication -> Sign In / Providers -> Email, turn OFF "Allow new users to sign up" so only you can log in)
4. Paste your Supabase Project URL and Anon Key into manage/config.js and push to GitHub.

PREVIEW LOCALLY:
1. Extract the ZIP file.
2. Open the gorkha-origins-demo folder.
3. Double-click index.html to open it in your browser.
4. An internet connection is needed for Google Fonts and the sample Unsplash photos.

BEFORE PUBLISHING:
- Email: contact@gorkhaorigins.com
- Phone: +91 90830 34515 / +91 62967 37457
- Instagram: https://www.instagram.com/gorkhaorigins/
- Facebook: https://www.facebook.com/profile.php?id=61596783788886
- Address: Shelpu, Bara Sittong, Khasmahal, Kurseong, Darjeeling, West Bengal, Kurseong 734008
- Google Maps location embed included.
- Replace sample photography with your own product and producer photos.
- Confirm the products and descriptions match what you actually sell.
- The contact button currently opens the visitor's email app; there is no database or online order system.

DEPLOYMENT:
This is a static HTML/CSS/JS site and can be deployed to Cloudflare Pages. For a simple upload, use the folder containing index.html, style.css and script.js as the site output directory. No build command is required.
