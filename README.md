# সব পত্রিকা

১. GitHub-এ **public** রিপো বানিয়ে এই ফোল্ডারের সব ফাইল (লুকানো `.github` সহ) আপলোড করুন।
২. Settings → Pages → Branch `main`, folder `/docs` → Save। সাইটের লিংক পেয়ে যাবেন।
৩. Actions ট্যাব → "update-news" → Run workflow। লগে দেখবেন কোন ফিড `OK`, কোনটা `FAIL`।
৪. `feeds.json`-এ ফিডের লিংক ঠিক করুন/যোগ করুন। `f` না থাকলে পত্রিকা শুধু লিংক তালিকায় থাকে।

Netlify/Cloudflare-এ হোস্ট করলে প্রতি ৩০ মিনিটে রি-ডিপ্লয় হয়ে সীমা শেষ হতে পারে। তখন `docs/index.html`-এর `DATA_URL` বদলে
`https://raw.githubusercontent.com/ইউজার/রিপো/main/docs/data/news.json` দিন।
