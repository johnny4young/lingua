cask "lingua" do
  arch arm: "arm64", intel: "x64"

  version "2.6.0"
  sha256 arm:   "0b1cfdb4ad4270a4c792f5d181b658d84159712bf3bee6de6e8dfcd9929ac3b3",
         intel: "42d2d5fb48f1b045a6cc87acd86d4a00b88d8fc282cb369055f8966772373d5e"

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
