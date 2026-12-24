cask "lingua" do
  arch arm: "arm64", intel: "x64"

  version "2.8.0"
  sha256 arm:   "d4435e5f86d20f1729b1ca7dbec1eb2157651c0293b811f1a45bc3a24bcc64d3",
         intel: "40c79626879d0399f20f33a77c0b5b2a505ba9b7cdc93cc5c1618e80ec91fd18"

  url "https://github.com/johnny4young/lingua/releases/download/v#{version}/Lingua-#{version}-mac-#{arch}.dmg"
  name "Lingua"
  desc "Multi-language code runner for your desktop"
  homepage "https://linguacode.dev/"

  livecheck do
    url :url
    strategy :github_latest
  end

  auto_updates true
  depends_on macos: :ventura

  app "lingua.app"

  zap trash: [
    "~/Library/Application Support/Lingua",
    "~/Library/Caches/com.lingua.app",
    "~/Library/Logs/Lingua",
    "~/Library/Preferences/com.lingua.app.plist",
    "~/Library/Saved Application State/com.lingua.app.savedState",
  ]
end
