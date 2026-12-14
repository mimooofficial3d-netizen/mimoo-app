// mimoo print studio — which database this copy of the app uses.
// Supabase → Project Settings → API: copy the Project URL and the publishable key here.
// The publishable key is safe to be public: the database only lets in emails listed in `members`.
window.MIMOO_CONFIG = {
  supabaseUrl: 'https://YOUR_PROJECT.supabase.co',
  supabaseKey: 'YOUR_PUBLISHABLE_KEY'
};
