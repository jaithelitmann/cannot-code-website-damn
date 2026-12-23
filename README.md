# RP Bank setup
1. Install Node.js (current LTS) from nodejs.org.
2. Make a free cluster at mongodb.com/atlas. Add a database user, allow your IP under Network Access, and copy the connection string.
3. Copy `.env.example` to `.env` and fill it in.
4. Run `npm install`, then `npm start`, and open http://localhost:3000
5. Log in with username `manager` and your MANAGER_PASSWORD, then add your tellers. Customers get no login.

To let other people use it, put it on a Node host (Render, Railway, etc.), add the same variables there, and allow that host in Atlas. Only use it over https.

Never share or upload your `.env` file.
