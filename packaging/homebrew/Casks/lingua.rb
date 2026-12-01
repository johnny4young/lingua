cask "lingua" do
  arch arm: "arm64", intel: "x64"

  version "2.5.0"
  sha256 arm:   "48dae96e580c3389f5d93e8e3f51590f641902325d02627957b0e06be332969b",
         intel: "3fac98627966124573732854f40e5ad2b5d50b800640228d68c65e40fa912267"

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
